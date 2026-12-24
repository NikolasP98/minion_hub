import { error, json, type RequestHandler } from '@sveltejs/kit';
import { getCoreCtx } from '$server/auth/core-ctx';
import { isModuleEnabled } from '$server/services/modules.service';
import { requireOrgCapability, shouldMaskSensitive } from '$server/services/rbac.service';
import { readStockCostComparison } from '$server/services/stock-cost-comparison.service';

/** Explicit opt-in comparison, no mutation method and no reuse of cached as-posted reports. */
export const GET: RequestHandler = async ({ locals, params }) => {
  await requireOrgCapability(locals, 'stock', 'view');
  await requireOrgCapability(locals, 'finance', 'view');
  if (await shouldMaskSensitive(locals, 'finance')) throw error(403);
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'stock')) || !(await isModuleEnabled(ctx, 'finances')))
    throw error(404);
  if (!params.id) throw error(404);
  const report = await readStockCostComparison(ctx, params.id);
  if (!report) throw error(404);
  return json(report, { headers: { 'Cache-Control': 'private, no-store' } });
};
