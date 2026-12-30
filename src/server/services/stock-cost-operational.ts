import { sql, type SQL } from 'drizzle-orm';
import type { CoreTx } from '$server/db/with-org-core';
import { round4 } from './stock.logic';
import { StockDecimal, stockDecimal } from './stock-exact-decimal';

async function projectedRows<T extends Record<string, unknown>>(
  tx: CoreTx,
  query: SQL,
): Promise<T[]> {
  // postgres.js returns rows directly. The embedded PostgreSQL test driver
  // wraps the same rows. Refuse unexpected results rather than treating them as zero.
  const result = (await tx.execute<T>(query)) as T[] | { rows: T[] };
  return Array.isArray(result) ? result : result.rows;
}

/** A cancellation reverses the value carried by the operational projection,
 * including an earlier value-only companion row. Quantity never comes from
 * the overlay. Keep posting sequence as BIGINT, not a JS number.
 */
export function listOperationalReversalLegs(tx: CoreTx, org: string, entry: string) {
  return tx
    .select({
      itemId: sql<string>`item_id`,
      warehouseId: sql<string>`warehouse_id`,
      qtyDelta: sql<string>`qty_delta::text`,
      valueDelta: sql<string>`value_delta::text`,
      costManaged: sql<boolean>`cost_managed`,
    })
    .from(sql`stk_cost_ledger_v1`)
    .where(sql`org_id=${org} and entry_id=${entry}::uuid`)
    .orderBy(sql`id`);
}

export const operationalIssueValues = listOperationalReversalLegs;

type IssueLeg = Awaited<ReturnType<typeof listOperationalReversalLegs>>[number];

type IssueTotal =
  | { basis: 'operational'; qty: StockDecimal; value: StockDecimal }
  | { basis: 'legacy'; qty: number; value: number };

export function totalOperationalIssue(
  legs: readonly IssueLeg[],
  keyFor: (leg: IssueLeg) => string,
) {
  const totals = new Map<string, IssueTotal>();
  for (const leg of legs) {
    const key = keyFor(leg);
    const total = totals.get(key);
    if (leg.costManaged) {
      if (total?.basis === 'legacy') throw new Error('inconsistent stock cost basis');
      totals.set(key, {
        basis: 'operational',
        qty: (total?.qty ?? StockDecimal.zero).minus(stockDecimal(leg.qtyDelta)),
        value: (total?.value ?? StockDecimal.zero).minus(stockDecimal(leg.valueDelta)),
      });
    } else {
      if (total?.basis === 'operational') throw new Error('inconsistent stock cost basis');
      totals.set(key, {
        basis: 'legacy',
        qty: (total?.qty ?? 0) - Number(leg.qtyDelta),
        value: (total?.value ?? 0) - Number(leg.valueDelta),
      });
    }
  }
  return new Map(
    [...totals].map(([key, total]) => [
      key,
      total.basis === 'operational'
        ? {
            realizedQty: total.qty.rounded(4).toString(),
            realizedValue: total.value.rounded(4).toString(),
          }
        : { realizedQty: String(round4(total.qty)), realizedValue: String(round4(total.value)) },
    ]),
  );
}

/** The cache is rebuilt from exact NUMERIC and BIGINT data, not JS floats.
 * The caller must already hold the normal stock write gate (as for all bin writes).
 */
export async function rebuildOperationalBinsInTx(tx: CoreTx, org: string, itemId?: string) {
  await tx.execute(sql`delete from stk_bins where org_id=${org}
     ${itemId ? sql`and item_id=${itemId}::uuid` : sql``}`);
  const rows = await projectedRows<{ item_id: string }>(
    tx,
    sql`
    insert into stk_bins(org_id,item_id,warehouse_id,qty,valuation_rate)
    select distinct on (item_id,warehouse_id) org_id,item_id,warehouse_id,qty_after,valuation_rate
    from stk_cost_ledger_v1 where org_id=${org}
      ${itemId ? sql`and item_id=${itemId}::uuid` : sql``}
    order by item_id,warehouse_id,id desc
    returning item_id`,
  );
  return { itemsAffected: new Set(rows.map((r) => r.item_id)).size, binsWritten: rows.length };
}
