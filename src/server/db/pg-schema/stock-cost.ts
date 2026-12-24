import { numeric, pgView, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Default-facing stock valuation stays as posted. Never use this view to post movement. */
export const stockReportBins = pgView('stk_cost_bins_report_v1', {
  orgId: text('org_id').notNull(),
  itemId: uuid('item_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  qty: numeric('qty').notNull(),
  valuationRate: numeric('valuation_rate').notNull(),
  asPostedValue: numeric('as_posted_value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}).existing();
