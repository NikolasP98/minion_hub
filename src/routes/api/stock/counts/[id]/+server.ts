import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { parseBody } from '$server/api/validate';
import { physicalCountConfirmationSchema as countEntryInput } from '$lib/stock/physical-count-contracts';
import { stockCountReadV1, stockCountConfirmV1 } from '$server/modules/stock-counts.capabilities';
export const GET: RequestHandler = async ({ locals, params }) => {
  await requireOrgCapability(locals, 'stock', 'view');
  return json(await stockCountReadV1.execute(await requireCoreCtx(locals), params.id));
};
export const POST: RequestHandler = async ({ locals, request, params }) => {
  await requireOrgCapability(locals, 'stock', 'edit');
  return json(
    await stockCountConfirmV1.execute(
      await requireCoreCtx(locals),
      params.id,
      await parseBody(request, countEntryInput),
    ),
  );
};
