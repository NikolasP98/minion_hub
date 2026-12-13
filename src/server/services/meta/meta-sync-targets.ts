import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import {
  metaAssets,
  metaConnections,
  metaSyncJobs,
  metaSyncTargetProgress,
  type MetaAsset,
  type MetaConnection,
  type MetaSyncJob,
} from '$server/db/pg-meta-schema';
import type { InstagramPolicy } from './instagram-policy.service';
import type { SyncKind } from './meta-sync.service';

export const META_SYNC_KINDS = ['posts', 'ads', 'messages', 'messages_tail'] as const;
export const META_MANUAL_TARGET_RUN = '{"targetMode":"manual"}';
const ENQUEUE_AGE_MS = 6 * 60 * 60_000;
const hash = (values: readonly unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');

export type TargetProgress = typeof metaSyncTargetProgress.$inferSelect;
export type MetaSyncTarget = {
  key: string;
  kind: SyncKind;
  asset: MetaAsset;
  connection: MetaConnection;
  revision: number | null;
  bindingVersion: string;
  progress: TargetProgress | undefined;
};

export function selectMetaSyncTargets(
  policy: Exclude<InstagramPolicy, { mode: 'legacy' }>,
  assets: MetaAsset[],
  connections: MetaConnection[],
  checkpointRows: TargetProgress[],
  now: Date,
): MetaSyncTarget[] {
  const byConnection = new Map(connections.map((connection) => [connection.id, connection]));
  const checkpoints = new Map(
    checkpointRows.map((checkpoint) => [checkpoint.targetKey, checkpoint]),
  );
  return assets.flatMap((asset) => {
    const connection = byConnection.get(asset.connectionId);
    if (!asset.enabled || !connection || connection.status === 'revoked') return [];
    let kinds: readonly SyncKind[];
    let revision: number | null = null;
    if (asset.kind === 'ig') {
      if (
        policy.mode !== 'qualified' ||
        !policy.enabled ||
        asset.parentPageId ||
        connection.kind !== 'ig_login' ||
        connection.status !== 'active' ||
        !connection.tokenCiphertext ||
        !connection.tokenIv ||
        (connection.tokenExpiresAt && connection.tokenExpiresAt <= now)
      )
        return [];
      const grants = Array.isArray(connection.grantedScopes) ? connection.grantedScopes : [];
      if (!grants.includes('instagram_business_basic') || grants.length <= 1) return [];
      kinds = grants.includes('instagram_business_manage_messages')
        ? ['posts', 'messages', 'messages_tail']
        : ['posts'];
      revision = policy.revision;
    } else {
      if (connection.kind === 'ig_login') return [];
      if (asset.kind === 'page') {
        if (!asset.pageTokenCiphertext || !asset.pageTokenIv) return [];
        kinds = ['posts', 'messages', 'messages_tail'];
      } else if (asset.kind === 'ad_account') {
        if (!connection.tokenCiphertext || !connection.tokenIv) return [];
        kinds = ['ads'];
      } else return [];
    }
    const bindingVersion = hash([
      connection.tokenCiphertext,
      connection.tokenIv,
      asset.pageTokenCiphertext,
      asset.pageTokenIv,
    ]);
    return kinds.map((kind) => {
      const key = hash([
        kind,
        asset.kind,
        asset.id,
        asset.externalId,
        connection.id,
        connection.kind,
      ]);
      return {
        key,
        kind,
        asset,
        connection,
        revision,
        bindingVersion,
        progress: checkpoints.get(key),
      };
    });
  });
}

export function targetDue(target: MetaSyncTarget, now: Date): boolean {
  const progress = target.progress;
  if (!progress?.completedAt || progress.cursor || progress.retryPending) return true;
  if (
    progress.completedRevision !== target.revision ||
    progress.bindingVersion !== target.bindingVersion
  )
    return true;
  return (
    now.getTime() - progress.completedAt.getTime() >
    (target.kind === 'messages_tail' ? 0 : ENQUEUE_AGE_MS)
  );
}

export function pendingMetaTargets(targets: MetaSyncTarget[], job: MetaSyncJob, now: Date) {
  return targets
    .filter((target) => {
      if (target.kind !== job.kind) return false;
      const p = target.progress;
      const matches =
        p?.bindingVersion === target.bindingVersion && p.policyRevision === target.revision;
      if (p?.jobId === job.id && matches) return Boolean(p.cursor || p.retryPending);
      return job.pageCursor === META_MANUAL_TARGET_RUN || targetDue(target, now);
    })
    .sort((a, b) => {
      const attempted = (target: MetaSyncTarget) =>
        target.progress?.jobId === job.id ? target.progress.attemptedAt.getTime() : 0;
      return (
        attempted(a) - attempted(b) ||
        a.asset.externalId.localeCompare(b.asset.externalId) ||
        a.key.localeCompare(b.key)
      );
    });
}

export async function readMetaSyncTargetsInTransaction(
  tx: CoreTx,
  orgId: string,
  policy: Exclude<InstagramPolicy, { mode: 'legacy' }>,
  now = new Date(),
) {
  const assets = await tx.select().from(metaAssets).where(eq(metaAssets.orgId, orgId));
  const connections = await tx
    .select()
    .from(metaConnections)
    .where(eq(metaConnections.orgId, orgId));
  const checkpoints = await tx
    .select()
    .from(metaSyncTargetProgress)
    .where(eq(metaSyncTargetProgress.orgId, orgId));
  return selectMetaSyncTargets(policy, assets, connections, checkpoints, now);
}

export function readMetaSyncTargets(
  ctx: CoreCtx,
  policy: Exclude<InstagramPolicy, { mode: 'legacy' }>,
) {
  return withOrgCore(ctx, (tx) => readMetaSyncTargetsInTransaction(tx, ctx.tenantId, policy));
}

export async function readScopedMetaJob(tx: CoreTx, orgId: string, jobId: string) {
  const [job] = await tx
    .select()
    .from(metaSyncJobs)
    .where(and(eq(metaSyncJobs.orgId, orgId), eq(metaSyncJobs.id, jobId)));
  return job;
}
