import type { Rule } from './types';
import { reconcilePhysicalCounts } from '$server/services/stock-physical-counts';

export const stockCountDueRule: Rule = {
  key: 'stock.physical_count.due',
  async evaluate(ctx, now) {
    // This producer commits the source and core notice together under the Stock gate.
    // Returning drafts for the runner's later transaction could resurrect a confirmed count.
    const upserted = await reconcilePhysicalCounts(ctx, now);
    return { upserts: [], resolve: [], committed: { upserted, resolved: 0 } };
  },
};
