import { sql, type SQLWrapper } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { instagramRequestPolicy, readInstagramProjection } from './instagram-request';
import { hasOrgCapability } from '../rbac.service';

function instagramMediaBindings(orgId: string, fileId: SQLWrapper | string) {
  return sql`from public.meta_post_media
    where org_id = ${orgId} and platform = 'ig' and file_id = ${fileId}`;
}

export function withoutInstagramMirror(orgId: string, fileId: SQLWrapper) {
  return sql`not exists (select 1 ${instagramMediaBindings(orgId, fileId)})`;
}

export function instagramMediaBinding(tx: CoreTx, orgId: string, fileId: string) {
  return tx.execute<{ post_id: string }>(sql`
    select post_id ${instagramMediaBindings(orgId, fileId)}
    order by post_id
    limit 1
  `);
}

export async function readInstagramFileList(
  ctx: CoreCtx,
  locals: App.Locals,
  platform: App.Platform | undefined,
  setHeaders: (headers: Record<string, string>) => void,
) {
  const projection = await readInstagramProjection(ctx, platform, setHeaders);
  return (
    projection && projection.includeInstagram && (await hasOrgCapability(locals, 'ads', 'view'))
  );
}

/** Check retained mirror custody before minting any browser-visible download URL. */
export async function readInstagramMedia(
  ctx: CoreCtx,
  platform: App.Platform | undefined,
  fileId: string,
) {
  const { runtime, policy } = await instagramRequestPolicy(ctx, platform);
  if (policy.mode === 'legacy') return null;
  const [binding] = await withOrgCore(ctx, (tx) => instagramMediaBinding(tx, ctx.tenantId, fileId));
  if (!binding) return null;
  return {
    runtime,
    policy,
    async bindingCurrent(tx: CoreTx) {
      const [latest] = await instagramMediaBinding(tx, ctx.tenantId, fileId);
      return latest?.post_id === binding.post_id;
    },
  };
}
