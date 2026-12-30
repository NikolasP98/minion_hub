import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { parseBody } from '$server/api/validate';
import {
  countScheduleInput,
  createCountSchedule,
  listCountSchedules,
} from '$server/services/stock-physical-counts';
export const GET: RequestHandler = async ({ locals }) => {
  await requireOrgCapability(locals, 'stock', 'view');
  return json(await listCountSchedules(await requireCoreCtx(locals)));
};
export const POST: RequestHandler = async ({ locals, request }) => {
  await requireOrgCapability(locals, 'stock', 'manage');
  return json(
    await createCountSchedule(
      await requireCoreCtx(locals),
      await parseBody(request, countScheduleInput),
    ),
    { status: 201 },
  );
};
