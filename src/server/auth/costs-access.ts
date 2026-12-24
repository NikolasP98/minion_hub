import { error } from '@sveltejs/kit';
import { isModuleEnabled } from '$server/services/modules.service';
import { costsResultEnabled } from '$server/services/costs-result-config';
import { requireOrgCapability, shouldMaskSensitive } from '$server/services/rbac.service';
import { requireCoreCtx, type CoreCtx } from './core-ctx';

/**
 * The one gate in front of costs and the result (spec 214): the page load and every API call.
 * Salaries are in there, so `finance:view` is not enough. 404 while the organization does not have
 * the page or Finances is off; 403 without `finance:manage` or without "Cost & margin".
 */
export async function requireCostsAccess(locals: App.Locals): Promise<CoreCtx> {
  const ctx = await requireCoreCtx(locals);
  if (!costsResultEnabled(ctx.tenantId) || !(await isModuleEnabled(ctx, 'finances')))
    throw error(404, 'Not found');
  await requireOrgCapability(locals, 'finance', 'manage');
  if (await shouldMaskSensitive(locals, 'finance'))
    throw error(403, 'finance: cost and margin required');
  return ctx;
}
