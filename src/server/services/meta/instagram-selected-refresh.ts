import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { decrypt, encrypt } from '$server/auth/crypto';
import type { CoreCtx } from '$server/auth/core-ctx';
import { metaAssets, metaConnections, type MetaAsset } from '$server/db/pg-meta-schema';
import type { CoreTx } from '$server/db/with-org-core';
import { refreshIgToken } from './graph-read';
import { qualifiedInstagramFetch } from './instagram-request';
import { withLockedInstagramPolicy, type InstagramRuntime } from './instagram-policy.service';
import { currentInstagramSyncActor, InstagramLanePaused } from './instagram-sync-lane';
import {
  instagramCredentialGeneration,
  instagramGrantEvidence,
  instagramGrantEvidenceKey,
  instagramMessages,
  instagramQaManager,
  instagramRefreshClaimKey,
  instagramRefreshRetry,
  instagramRefreshRetryKey,
  verifiedInstagramScopes,
} from './instagram-qa-owner';
import { liveMetaJob, type MetaJobExecution } from './meta-sync-execution';
import { metaTargetBindingVersion, type MetaSyncTarget } from './meta-sync-targets';

const refreshWindowMs = 7 * 24 * 3600 * 1000;
const reservationMs = 30_000;
const retryableSocketErrors = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

export class InstagramRefreshDeferred extends Error {}

type Claim = {
  state: 'reserved' | 'armed' | 'unresolved';
  id: string;
  jobId: string;
  ownerId: string;
  generation: number;
  revision: number;
  credential: string;
  until: number;
};

function currentClaim(asset: MetaAsset): Claim | null {
  const raw = (asset.meta as Record<string, unknown> | null)?.[instagramRefreshClaimKey];
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object') throw new InstagramLanePaused();
  const claim = raw as Claim;
  if (
    !['reserved', 'armed', 'unresolved'].includes(claim.state) ||
    typeof claim.id !== 'string' ||
    typeof claim.ownerId !== 'string' ||
    typeof claim.jobId !== 'string' ||
    typeof claim.credential !== 'string' ||
    !Number.isSafeInteger(claim.until) ||
    !Number.isSafeInteger(claim.generation) ||
    !Number.isSafeInteger(claim.revision)
  )
    throw new InstagramLanePaused();
  return claim;
}

async function writeClaim(tx: CoreTx, asset: MetaAsset, claim: Claim | null) {
  const meta = { ...(asset.meta as Record<string, unknown>) };
  if (claim) meta[instagramRefreshClaimKey] = claim;
  else delete meta[instagramRefreshClaimKey];
  await tx
    .update(metaAssets)
    .set({ meta })
    .where(and(eq(metaAssets.id, asset.id), eq(metaAssets.orgId, asset.orgId)));
}

/** Exactly one qualified job owns a refresh of the selected connection. */
export async function refreshSelectedInstagram(
  ctx: CoreCtx,
  runtime: InstagramRuntime,
  execution: MetaJobExecution,
  target: MetaSyncTarget,
): Promise<MetaSyncTarget> {
  const captured = target.connection;
  if (target.revision === null || !captured.tokenExpiresAt) return target;
  if (captured.tokenExpiresAt.getTime() - Date.now() >= refreshWindowMs) return target;
  const revision = target.revision;
  const id = randomUUID();
  const credential = instagramCredentialGeneration(captured);
  const lease = execution.lease;
  if (lease.orgId !== ctx.tenantId) throw new InstagramLanePaused();
  const owner = {
    id,
    jobId: lease.jobId,
    ownerId: lease.ownerId,
    generation: lease.generation,
    revision,
    credential,
  };

  async function readCurrent(tx: CoreTx) {
    if (execution.signal.aborted) return null;
    const job = await liveMetaJob(tx, lease, 'update');
    if (!job?.leaseExpiresAt || job.kind !== target.kind) return null;
    if (!(await currentInstagramSyncActor(tx, ctx, runtime, true))) return null;
    const [connection] = await tx
      .select()
      .from(metaConnections)
      .where(and(eq(metaConnections.orgId, ctx.tenantId), eq(metaConnections.id, captured.id)))
      .for('update');
    const [asset] = await tx
      .select()
      .from(metaAssets)
      .where(and(eq(metaAssets.orgId, ctx.tenantId), eq(metaAssets.id, target.asset.id)))
      .for('update');
    if (
      !connection ||
      !asset?.enabled ||
      connection.status !== 'active' ||
      connection.connectedBy !== captured.connectedBy ||
      (connection.connectedBy !== null && connection.connectedBy !== instagramQaManager)
    )
      return null;
    const [clock] = await tx.execute<{ now_ms: number }>(
      sql`select floor(extract(epoch from clock_timestamp()) * 1000)::float8 as now_ms`,
    );
    const now = clock?.now_ms ?? Number.POSITIVE_INFINITY;
    if (
      now >= job.leaseExpiresAt.getTime() ||
      !connection.tokenExpiresAt ||
      now >= connection.tokenExpiresAt.getTime() ||
      connection.status !== captured.status ||
      connection.tokenExpiresAt.getTime() !== captured.tokenExpiresAt?.getTime() ||
      connection.updatedAt.getTime() !== captured.updatedAt.getTime() ||
      instagramCredentialGeneration(connection) !== credential ||
      metaTargetBindingVersion(asset, connection) !== target.bindingVersion ||
      JSON.stringify(connection.grantedScopes) !== JSON.stringify(captured.grantedScopes)
    )
      return null;
    const scopes = verifiedInstagramScopes(asset, connection);
    if (!scopes || (target.kind !== 'posts' && !scopes.includes(instagramMessages))) return null;
    return {
      connection,
      asset,
      scopes,
      now,
      expiresAt: connection.tokenExpiresAt,
      leaseUntil: job.leaseExpiresAt.getTime(),
    };
  }

  function withCurrent<T>(
    apply: (
      tx: CoreTx,
      current: NonNullable<Awaited<ReturnType<typeof readCurrent>>>,
    ) => Promise<T>,
  ) {
    return withLockedInstagramPolicy(ctx, runtime, async (tx, policy) => {
      if (policy.mode !== 'qualified' || !policy.enabled || policy.revision !== revision)
        return null;
      const current = await readCurrent(tx);
      return current ? apply(tx, current) : null;
    });
  }

  function owns(claim: Claim | null, now: number, state: Claim['state']): claim is Claim {
    return (
      !!claim &&
      claim.state === state &&
      now < claim.until &&
      claim.id === id &&
      claim.generation === owner.generation &&
      claim.ownerId === owner.ownerId &&
      claim.jobId === owner.jobId &&
      claim.revision === revision &&
      claim.credential === credential
    );
  }

  const reserved = await withCurrent(
    async (tx, { asset, connection, expiresAt, now, leaseUntil }) => {
      if (expiresAt.getTime() - now >= refreshWindowMs) return false;
      const retry = instagramRefreshRetry(asset, connection, revision);
      if (retry && now < retry.until) return false;
      const existing = currentClaim(asset);
      if (existing?.state === 'armed' && now >= existing.until) {
        await writeClaim(tx, asset, { ...existing, state: 'unresolved' });
        return false;
      }
      if (existing && (existing.state !== 'reserved' || now < existing.until)) return false;
      const until = Math.min(now + reservationMs, leaseUntil);
      await writeClaim(tx, asset, { ...owner, until, state: 'reserved' });
      return true;
    },
  );
  if (!reserved) throw new InstagramLanePaused();

  let possiblyAccepted = false;
  let settled = false;
  try {
    if (!captured.tokenCiphertext || !captured.tokenIv) throw new InstagramLanePaused();
    const token = decrypt(captured.tokenCiphertext, captured.tokenIv);
    const sender = qualifiedInstagramFetch(
      ctx,
      runtime,
      revision,
      async (tx) => {
        const current = await readCurrent(tx);
        return !!current && owns(currentClaim(current.asset), current.now, 'armed');
      },
      true,
      {
        beforeHandoff: async () =>
          (await withCurrent(async (tx, { asset, now }) => {
            const claim = currentClaim(asset);
            if (!owns(claim, now, 'reserved')) return false;
            await writeClaim(tx, asset, { ...claim, state: 'armed' });
            return true;
          })) === true,
        accept: (write) => {
          possiblyAccepted = true;
          const sent = write();
          possiblyAccepted = sent;
          return sent;
        },
      },
    );
    const result = await refreshIgToken(
      { token },
      {
        signal: execution.signal,
        fetchImpl: async (input, init) => {
          try {
            return await sender(input, init);
          } catch (cause) {
            const code = (cause as NodeJS.ErrnoException | null)?.code;
            const timeout = init?.signal?.reason?.name === 'TimeoutError';
            if (
              !possiblyAccepted &&
              !execution.signal.aborted &&
              (timeout || (code && retryableSocketErrors.has(code)))
            ) {
              // Prove the original authority is still current before granting a retry cadence.
              // The claim and cooldown transition together, across all manual and scheduled kinds.
              const deferred = await withCurrent(async (tx, { asset, connection, now }) => {
                const claim = currentClaim(asset);
                if (!owns(claim, now, 'reserved') && !owns(claim, now, 'armed')) return false;
                const previous = instagramRefreshRetry(asset, connection, revision);
                const attempts = Math.min(5, (previous?.attempts ?? 0) + 1);
                const until = now + Math.min(15 * 60_000, 60_000 * 2 ** (attempts - 1));
                const meta = {
                  ...(asset.meta as Record<string, unknown>),
                  [instagramRefreshRetryKey]: { credential, revision, attempts, until },
                };
                await writeClaim(tx, { ...asset, meta }, null);
                return true;
              });
              settled = deferred === true;
            }
            throw cause;
          }
        },
      },
    );
    if (settled) throw new InstagramRefreshDeferred();
    const seconds = result.data?.expires_in;
    if (
      !result.ok ||
      !result.data?.access_token ||
      typeof seconds !== 'number' ||
      !Number.isSafeInteger(seconds) ||
      seconds <= 0 ||
      seconds > 365 * 24 * 3600
    )
      throw new InstagramLanePaused();
    const { ciphertext, iv } = encrypt(result.data.access_token);
    const fresh = await withCurrent(async (tx, { asset, connection, scopes, now }) => {
      const claim = currentClaim(asset);
      if (!owns(claim, now, 'armed')) return null;
      // readCurrent holds the row carrying the original credential, expiry and update timestamp.
      const [updated] = await tx
        .update(metaConnections)
        .set({
          tokenCiphertext: ciphertext,
          tokenIv: iv,
          tokenExpiresAt: new Date(now + seconds * 1000),
          updatedAt: new Date(now),
        })
        .where(and(eq(metaConnections.id, connection.id), eq(metaConnections.orgId, ctx.tenantId)))
        .returning();
      const [deadline] = await tx.execute<{ current: boolean }>(
        sql`select clock_timestamp() < to_timestamp(${claim.until / 1000}) as current`,
      );
      if (
        !updated ||
        !deadline?.current ||
        !(await liveMetaJob(tx, lease, 'update')) ||
        execution.signal.aborted
      )
        throw new InstagramLanePaused();
      const meta: Record<string, unknown> = {
        ...(asset.meta as Record<string, unknown>),
        [instagramGrantEvidenceKey]: instagramGrantEvidence(asset.externalId, updated, scopes),
      };
      delete meta[instagramRefreshRetryKey];
      await writeClaim(tx, { ...asset, meta }, null);
      const updatedAsset = { ...asset, meta };
      delete meta[instagramRefreshClaimKey];
      return {
        ...target,
        asset: updatedAsset,
        connection: updated,
        bindingVersion: metaTargetBindingVersion(updatedAsset, updated),
      };
    });
    if (!fresh) throw new InstagramLanePaused();
    settled = true;
    return fresh;
  } finally {
    if (!settled) {
      // This is claim settlement only. Preserve a competing credential and every business effect.
      await withLockedInstagramPolicy(ctx, runtime, async (tx) => {
        if (!(await liveMetaJob(tx, lease, 'update'))) return;
        await tx
          .select({ id: metaConnections.id })
          .from(metaConnections)
          .where(and(eq(metaConnections.orgId, ctx.tenantId), eq(metaConnections.id, captured.id)))
          .for('update');
        const [asset] = await tx
          .select()
          .from(metaAssets)
          .where(and(eq(metaAssets.orgId, ctx.tenantId), eq(metaAssets.id, target.asset.id)))
          .for('update');
        if (!asset) return;
        const claim = currentClaim(asset);
        if (claim?.id !== id) return;
        await writeClaim(tx, asset, possiblyAccepted ? { ...claim, state: 'unresolved' } : null);
      }).catch(() => {});
    }
  }
}
