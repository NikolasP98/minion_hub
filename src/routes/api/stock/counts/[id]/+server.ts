import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { parseBody } from '$server/api/validate';
import {
  countEntryInput,
  confirmPhysicalCount,
  getCountOccurrence,
} from '$server/services/stock-physical-counts';
export const GET: RequestHandler = async ({ locals, params }) => {
  await requireOrgCapability(locals, 'stock', 'view');
  return json(await getCountOccurrence(await requireCoreCtx(locals), params.id));
};
export const POST: RequestHandler = async ({ locals, request, params }) => {
  await requireOrgCapability(locals, 'stock', 'edit');
  return json(
    await confirmPhysicalCount(
      await requireCoreCtx(locals),
      params.id,
      await parseBody(request, countEntryInput),
    ),
  );
};
