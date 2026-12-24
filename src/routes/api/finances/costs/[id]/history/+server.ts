import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { requireCostsAccess } from '$server/auth/costs-access';
import { costHistory } from '$server/services/finance-costs.service';
import { costCall } from '../../_shared';

export const GET: RequestHandler = async ({ locals, params }) => {
  const ctx = await requireCostsAccess(locals);
  return costCall(async () => json(await costHistory(ctx, params.id!)));
};
