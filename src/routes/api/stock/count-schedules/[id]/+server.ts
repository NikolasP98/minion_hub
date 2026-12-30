import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { parseBody } from '$server/api/validate';
import { countScheduleInput, updateCountSchedule } from '$server/services/stock-physical-counts';
export const PUT: RequestHandler = async ({ locals, request, params }) => {
  await requireOrgCapability(locals, 'stock', 'manage');
  return json(
    await updateCountSchedule(
      await requireCoreCtx(locals),
      params.id,
      await parseBody(request, countScheduleInput),
    ),
  );
};
