import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { type CoreTx, withOrgCoreTransaction } from '$server/db/with-org-core';

export async function readStockCostEpoch(ctx: CoreCtx): Promise<string> {
  return getOrgTransactionDb(ctx.db).transaction((tx) =>
    withOrgCoreTransaction(ctx, tx as unknown as CoreTx, async (scoped) => {
      // Count is a durable monotonic per-tenant epoch because the activation
      // table is append-only and publication happens in the valuation commit.
      const [row] = await scoped.execute<{ epoch: string }>(sql`
        select count(*)::text as epoch from public.stk_cost_activations where org_id=${ctx.tenantId}`);
      if (!row || typeof row.epoch !== 'string' || !/^\d+$/.test(row.epoch))
        throw new Error('stock_cost_epoch_unavailable');
      return row.epoch;
    }),
  );
}

/** A late loader may populate an old generation, but cannot return it after a
 * known publication or serve it to another process reading the new epoch. */
export async function withStockCostCacheEpoch<T>(
  epoch: () => Promise<string>,
  read: (version: string) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const version = await epoch();
    const value = await read(version);
    if ((await epoch()) === version) return value;
  }
  throw new Error('stock_cost_epoch_changed');
}
