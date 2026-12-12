import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { instagramRequestPolicy } from './instagram-request';

function instagramMediaBinding(tx: CoreTx, orgId: string, fileId: string) {
  return tx.execute<{ post_id: string }>(sql`
    select post_id from public.meta_post_media
    where org_id = ${orgId} and platform = 'ig' and file_id = ${fileId}
    order by post_id
    limit 1
  `);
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
