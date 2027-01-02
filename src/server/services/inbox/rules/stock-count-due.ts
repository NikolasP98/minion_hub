import type { Rule } from './types';
import { stockCountReconcileV1 } from '$server/modules/stock-counts.capabilities';

export const stockCountDueRule: Rule = {
  key: 'stock.physical_count.due',
  async evaluate(ctx, now) {
    // This producer commits the source and core notice together under the Stock gate.
    // Returning drafts for the runner's later transaction could resurrect a confirmed count.
    const upserted = await stockCountReconcileV1.execute(ctx, now);
    return { upserts: [], resolve: [], committed: { upserted, resolved: 0 } };
  },
};
