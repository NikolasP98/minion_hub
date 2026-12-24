import { and, eq, sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { CoreTx } from '$server/db/with-org-core';
import {
  metaAssets,
  metaConnections,
  type MetaAsset,
  type MetaConnection,
} from '$server/db/pg-meta-schema';
import {
  instagramGrantEvidenceKey,
  instagramQaManager,
  instagramRefreshClaimKey,
  verifiedInstagramScopes,
} from './instagram-qa-owner';
import { qualifiedInstagramFetch, readInstagramResponseViewer } from './instagram-request';
import {
  withLockedInstagramPolicy,
  type InstagramPolicy,
  type InstagramRuntime,
} from './instagram-policy.service';
import { liveMetaJob, type MetaJobExecution } from './meta-sync-execution';

export class InstagramLanePaused extends Error {}

/** Scheduled leases have worker authority. Inline leases also need the current actor. */
export async function currentInstagramSyncActor(
  tx: CoreTx,
  ctx: CoreCtx,
  runtime: InstagramRuntime,
  requireManager: boolean,
) {
  if (!ctx.profileId) return runtime.role === 'worker';
  if (requireManager && ctx.profileId !== instagramQaManager) return false;
  const caps = await readInstagramResponseViewer(tx, ctx, requireManager);
  return Boolean(caps?.can('ads', 'manage'));
}

export type InstagramSyncLane = {
  asset: MetaAsset;
  fetchImpl: typeof fetch;
  withOwnership: MetaJobExecution['withOwnership'];
};

export function instagramSyncLane(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  scope: {
    policy: InstagramPolicy;
    runtime: InstagramRuntime | null;
    connections?: ReadonlyMap<string, MetaConnection>;
  },
  asset: MetaAsset,
  grant: 'instagram_business_basic' | 'instagram_business_manage_messages',
): InstagramSyncLane | null {
  const { policy, runtime } = scope;
  if (policy.mode !== 'qualified' || !policy.enabled || !runtime || asset.parentPageId) return null;
  const connection = scope.connections?.get(asset.connectionId);
  if (!connection?.tokenCiphertext || !connection.tokenIv) return null;
  const { tokenCiphertext, tokenIv, connectedBy } = connection;
  const qualifiedRuntime = runtime;
  const verified = verifiedInstagramScopes(asset, connection);
  const grantEvidence = (asset.meta as Record<string, unknown> | null)?.[instagramGrantEvidenceKey];

  async function binding(tx: CoreTx) {
    if (!(await currentInstagramSyncActor(tx, ctx, qualifiedRuntime, Boolean(verified))))
      return false;
    const [row] = await tx
      .select({ id: metaAssets.id })
      .from(metaAssets)
      .innerJoin(
        metaConnections,
        and(
          eq(metaConnections.orgId, metaAssets.orgId),
          eq(metaConnections.id, metaAssets.connectionId),
        ),
      )
      .where(
        and(
          eq(metaAssets.id, asset.id),
          eq(metaAssets.orgId, ctx.tenantId),
          eq(metaAssets.connectionId, asset.connectionId),
          eq(metaAssets.externalId, asset.externalId),
          eq(metaAssets.enabled, true),
          eq(metaAssets.kind, 'ig'),
          sql`${metaAssets.parentPageId} is null`,
          eq(metaConnections.kind, 'ig_login'),
          eq(metaConnections.status, 'active'),
          sql`${metaConnections.connectedBy} is not distinct from ${connectedBy}::text`,
          eq(metaConnections.tokenCiphertext, tokenCiphertext),
          eq(metaConnections.tokenIv, tokenIv),
          sql`${metaConnections.grantedScopes} @> ${JSON.stringify(['instagram_business_basic', grant])}::jsonb`,
          sql`${metaAssets.meta}->${instagramRefreshClaimKey} is null`,
          verified
            ? sql`${metaAssets.meta}->${instagramGrantEvidenceKey} = ${JSON.stringify(grantEvidence)}::jsonb`
            : sql`jsonb_array_length(${metaConnections.grantedScopes}) > 1`,
          sql`(${metaConnections.tokenExpiresAt} is null or ${metaConnections.tokenExpiresAt} > clock_timestamp())`,
        ),
      )
      .for('share');
    return Boolean(row);
  }

  return {
    asset,
    fetchImpl: qualifiedInstagramFetch(
      ctx,
      runtime,
      policy.revision,
      async (tx) =>
        !execution.signal.aborted &&
        Boolean(await liveMetaJob(tx, execution.lease, 'share')) &&
        (await binding(tx)),
    ),
    withOwnership: (operation) =>
      withLockedInstagramPolicy(ctx, runtime, async (tx, current) => {
        if (
          current.mode !== 'qualified' ||
          !current.enabled ||
          current.revision !== policy.revision ||
          execution.signal.aborted
        ) {
          throw new InstagramLanePaused();
        }
        const job = await liveMetaJob(tx, execution.lease, 'update');
        if (!job || !(await binding(tx))) throw new InstagramLanePaused();
        return operation(tx, job);
      }),
  };
}
