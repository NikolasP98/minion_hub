import type { FinanceSettingsContribution } from '$lib/modules/finances/settings';
import { financesFacts } from '$lib/modules/finances/facts';
import { susiiFacts } from '$lib/modules/susii/facts';
import type { CoreCtx } from '$server/auth/core-ctx';
import { isSusiiEnabled } from '$server/services/finance-availability';
import { getSource, sourceHasCredentials } from '$server/services/finance.service';

export async function loadFinanceSettingsContributions(
  ctx: CoreCtx,
): Promise<FinanceSettingsContribution[]> {
  const [slot] = financesFacts.slots;
  const [contribution] = susiiFacts.contributions;
  if (contribution.slot !== slot || !(await isSusiiEnabled(ctx))) return [];
  const source = await getSource(ctx, susiiFacts.id);
  const config = source?.config as { businessId?: unknown } | undefined;
  return [
    {
      id: contribution.id,
      connection: source
        ? {
            businessId: typeof config?.businessId === 'number' ? config.businessId : null,
            enabled: source.enabled,
            hasCredentials: sourceHasCredentials(source),
            lastSyncAt: source.lastSyncAt,
            lastProbeStatus: source.lastProbeStatus,
          }
        : null,
    },
  ];
}
