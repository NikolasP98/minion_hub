import type { PageServerLoad } from './$types';
import { requireCostsAccess } from '$server/auth/costs-access';
import { getFinSettings } from '$server/services/finance.service';
import { resultForPeriod } from '$server/services/finance-costs.service';
import { guarded } from '$server/services/guarded-query';
import { resolveResultWindow } from '$lib/finance/cost-allocation';
import { instantDateKey } from '$lib/time/zoned';

export const load: PageServerLoad = async ({ locals, url, depends }) => {
  depends('finances:result');
  const ctx = await requireCostsAccess(locals);
  // Not streamed: a wrong or missing line must fail the page, not leave a partial result.
  return {
    result: await guarded('finance-result', async () => {
      const { timezone } = await getFinSettings(ctx);
      const window = resolveResultWindow(url, instantDateKey(new Date(), timezone));
      return resultForPeriod(ctx, window, locals.orgKind, locals.moduleStates ?? {});
    }),
  };
};
