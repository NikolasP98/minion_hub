import { customType, numeric, pgTable, pgView, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Default-facing stock valuation stays as posted. Never use this view to post movement. */
export const stockReportBins = pgView('stk_cost_bins_report_v1', {
  orgId: text('org_id').notNull(),
  itemId: uuid('item_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  qty: numeric('qty').notNull(),
  valuationRate: numeric('valuation_rate').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}).existing();

/** A ledger id stays decimal text: a JavaScript number loses digits above 2^53. */
const bigintText = customType<{ data: string; driverData: string }>({ dataType: () => 'bigint' });

/**
 * Insert shape of `stk_accruals`, the only place that names `ledger_position`. `stkAccruals` leaves
 * it out on purpose: whole accrual rows are returned by the API and archived in correction receipts.
 */
export const stkAccrualInserts = pgTable('stk_accruals', {
  orgId: text('org_id').notNull(),
  source: text('source').notNull(),
  sourceId: uuid('source_id').notNull(),
  finProductId: uuid('fin_product_id'),
  itemId: uuid('item_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  qtyConsumption: numeric('qty_consumption').notNull(),
  qty: numeric('qty').notNull(),
  estUnitCost: numeric('est_unit_cost').notNull(),
  estValue: numeric('est_value').notNull(),
  ledgerPosition: bigintText('ledger_position'),
});
