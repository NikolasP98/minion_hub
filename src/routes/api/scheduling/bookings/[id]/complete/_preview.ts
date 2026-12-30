import { error, json } from '@sveltejs/kit';
import type { CoreCtx } from '$server/auth/core-ctx';
import { isModuleEnabled } from '$server/services/modules.service';
import { hasOrgCapability } from '$server/services/rbac.service';
import { previewCompletion } from '$server/services/booking-completion.service';

/**
 * The completion preview (`GET …/complete`, scheduling and POS): the rows the
 * dialog shows (open accruals + service defaults) and the `completionRevision`
 * binding them, read in one snapshot. Stock rows only for callers who can
 * already read stock. The caller has authorized the read and resolved `ctx`.
 * `?after=<id>,<id>`: the services of the same visit completed before this one.
 */
export async function completionPreviewResponse(
  locals: App.Locals,
  ctx: CoreCtx,
  id: string,
  url: URL,
): Promise<Response> {
  const stockRows =
    (await isModuleEnabled(ctx, 'stock')) && (await hasOrgCapability(locals, 'stock', 'view'));
  const preview = await previewCompletion(ctx, id, {
    stockRows,
    after: (url.searchParams.get('after') ?? '').split(',').filter(Boolean).slice(0, 50),
  });
  if (!preview) throw error(404, 'booking not found');
  return json(preview, { headers: { 'cache-control': 'no-store' } });
}
