/**
 * Stock management (P5, ERPNext-based) — Supabase PG, org-scoped via
 * withOrgCore (app_ledger role + app.current_org_id GUC, forced RLS).
 * Companion migration: supabase/migrations/20260702120000_stock.sql (meta-repo
 * root). Design: specs/2026-07-02-hub-erp-agent-native-audit.md §7.
 *
 * stk_ledger is the append-only source of truth; stk_bins is a rebuildable
 * cache. ONLY stock.service.ts's submitEntry/cancelEntry write the ledger —
 * see stock.logic.ts for the (pure) valuation math both rest on.
 */

import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
  index,
  primaryKey,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const stkItems = pgTable(
  'stk_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id').notNull(),
    /** MASTER item identity — see fin_products.sku for the rationale. */
    sku: uuid('sku').notNull().defaultRandom(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    uom: text('uom').notNull().default('unit'),
    // TODO(handoff): item_group/reorder_qty/moq (this column + reorderQty +
    // moq below) moved to custom-property columns 2026-09-30 (proposal
    // 2026-09-30-hub-stock-item-optional-fields-to-custom-columns.md). Kept
    // read-only (no writer) for one release; drop all three in a follow-up
    // migration once the parallel backfill script is verified in prod.
    itemGroup: text('item_group'),
    isStockItem: boolean('is_stock_item').notNull().default(true),
    reorderLevel: numeric('reorder_level'),
    reorderQty: numeric('reorder_qty'),
    /** Minimum order quantity, in `uom`. Supply-side (#12). */
    moq: numeric('moq'),
    /** Standing supplier — soft ref → parties. NOTE stk_entries.party_id is the
     *  supplier on one RECEIPT; this is the item's default. Last restock COST is
     *  NOT stored — it derives exactly from stk_ledger (see lastRestockByItem). */
    defaultSupplierPartyId: uuid('default_supplier_party_id'),
    /** P5.1b: unit services consume this item in, e.g. 'ml', when it differs
     *  from `uom` (the stock/ledger unit, e.g. 'caja'). Null = same as uom. */
    consumptionUom: text('consumption_uom'),
    /** Conversion factor: 1 stock uom = N consumption uom (e.g. 500 ml/caja). */
    unitsPerStockUom: numeric('units_per_stock_uom'),
    /** Display-only (e.g. 10 bottles/caja) for the ConsumptionGauge SVG. */
    subunitsPerStockUom: numeric('subunits_per_stock_uom'),
    /** Opts the item into the ConsumptionGauge diagram. */
    diagramEnabled: boolean('diagram_enabled').notNull().default(false),
    /** Shape ids from stock-svg.ts; null = registry default. unit = stock-uom
     *  container (box/tray…), subunit = vessel (bottle/vial…). */
    unitSvg: text('unit_svg'),
    subunitSvg: text('subunit_svg'),
    /** v1: 'moving_avg' only (ponytail: FIFO deferred until someone needs it). */
    valuationMethod: text('valuation_method').notNull().default('moving_avg'),
    /** Soft ref → fin_products (bridge to the SUSII-synced catalog). */
    finProductId: uuid('fin_product_id'),
    /** `aliases: string[]` — other import sources' codes for this same item. */
    metadata: jsonb('metadata').notNull().default({}),
    /** NULL = active. Set (not deleted) by archiveItems — see
     *  20260928120000_stk_items_archived_at.sql. A stocked-but-archived item
     *  stays in ledgers/bins; it just drops out of pickers and the default list. */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('stk_items_org_code_uniq').on(t.orgId, t.code),
    index('stk_items_org_idx').on(t.orgId),
    // At most ONE item may back a given fin_product — resolveIssueLines and
    // the derived `kind` both assume it. Companion migration:
    // 20260719230000_stk_items_fin_product_uniq.sql
    uniqueIndex('stk_items_org_fin_product_uniq')
      .on(t.orgId, t.finProductId)
      .where(sql`fin_product_id is not null`),
  ],
);

export const stkWarehouses = pgTable(
  'stk_warehouses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id').notNull(),
    name: text('name').notNull(),
    /** Tree; cycle-guarded in stock.logic.ts (wouldCreateCycle), not the DB. */
    parentId: uuid('parent_id'),
    /** Accrual paths (booking create) have no warehouse input — this org's
     *  default is used, else the earliest-created. One per org (partial uniq). */
    isDefault: boolean('is_default').notNull().default(false),
    /** NULL = active. Set (not deleted) by updateWarehouse's archive guard —
     *  see 20260823120000_stk_warehouses_archived.sql. */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('stk_warehouses_org_idx').on(t.orgId),
    index('stk_warehouses_org_parent_idx').on(t.orgId, t.parentId),
  ],
);

export const stkEntries = pgTable(
  'stk_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id').notNull(),
    /** Naming series (STE-YYYY-#####), stamped at submit — see naming-series.ts. */
    humanId: text('human_id'),
    /** 'receipt' | 'issue' | 'transfer' | 'adjustment' — see stock.logic.ts ENTRY_TYPES. */
    type: text('type').notNull(),
    /** 'draft' | 'submitted' | 'cancelled' — see stock.logic.ts ENTRY_STATUSES. */
    status: text('status').notNull().default('draft'),
    /** Soft ref → parties (supplier/customer). */
    partyId: uuid('party_id'),
    note: text('note'),
    /** Set at submit. */
    postedAt: timestamp('posted_at', { withTimezone: true }),
    /** Physical time when different from posting time (e.g. booking start). */
    physicalAt: timestamp('physical_at', { withTimezone: true }),
    createdBy: text('created_by'),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Invoice ID is UUID text in metadata: normalize legacy case/space variants.
    // Companion migration 20260909090200_stock_invoice_issue_identity.sql.
    uniqueIndex('stk_entries_org_active_invoice_issue_uniq').on(
      t.orgId,
      sql`lower(btrim(${t.metadata}->>'invoiceId'))`,
    ).where(sql`type='issue' AND status IN ('draft', 'submitted')
        AND jsonb_typeof(metadata->'invoiceId') = 'string'
        AND btrim(metadata->>'invoiceId') <> ''`),
    index('stk_entries_org_status_idx').on(t.orgId, t.status),
    index('stk_entries_org_created_idx').on(t.orgId, t.createdAt),
  ],
);

/** org_id is denormalized from the parent entry — needed on the row itself for RLS. */
export const stkEntryLines = pgTable(
  'stk_entry_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id').notNull(),
    entryId: uuid('entry_id').notNull(),
    itemId: uuid('item_id').notNull(),
    qty: numeric('qty').notNull(),
    uom: text('uom'),
    /** Required for receipt lines / positive adjustments; ignored for issues
     *  (those consume at the bin's current valuation rate). */
    rate: numeric('rate'),
    fromWarehouseId: uuid('from_warehouse_id'),
    toWarehouseId: uuid('to_warehouse_id'),
    lineNo: integer('line_no').notNull().default(0),
  },
  (t) => [
    index('stk_entry_lines_entry_idx').on(t.entryId),
    index('stk_entry_lines_org_idx').on(t.orgId),
  ],
);

// Spec 135 S1. The SQL migration owns RLS, constraints and immutable locks.
export const stkCounts = pgTable('stk_counts', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: text('org_id').notNull(),
  humanId: text('human_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  countedAt: timestamp('counted_at', { withTimezone: true }).notNull(),
  status: text('status', { enum: ['draft', 'locked'] })
    .notNull()
    .default('draft'),
  note: text('note'),
  createdBy: uuid('created_by').notNull(),
  lockedBy: uuid('locked_by'),
  lockedAt: timestamp('locked_at', { withTimezone: true }),
  adjustmentEntryId: uuid('adjustment_entry_id'),
  metadata: jsonb('metadata').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const stkCountLines = pgTable('stk_count_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: text('org_id').notNull(),
  countId: uuid('count_id').notNull(),
  itemId: uuid('item_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  countedQty: numeric('counted_qty'),
  systemQty: numeric('system_qty'),
  note: text('note'),
  prevLineId: uuid('prev_line_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const stkCheckpointSkips = pgTable('stk_checkpoint_skips', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  orgId: text('org_id').notNull(),
  countLineId: uuid('count_line_id').notNull(),
  entryId: uuid('entry_id').notNull(),
  entryLineId: uuid('entry_line_id'),
  itemId: uuid('item_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  qtyDelta: numeric('qty_delta').notNull(),
  phase: text('phase', { enum: ['submit', 'cancel'] }).notNull(),
  physicalAt: timestamp('physical_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * APPEND-ONLY. `id` is a bigserial (not uuid) so it doubles as the strict
 * total order rebuildBins replays on. `qtyAfter`/`valuationRate` are the
 * resulting BIN snapshot immediately after this row commits — rebuildBins
 * just takes the latest row per (item, warehouse); no re-derivation.
 * DB grants omit update/delete for the app_ledger role (see migration) —
 * append-only is enforced at the privilege layer, not just by convention.
 */
export const stkLedger = pgTable(
  'stk_ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orgId: text('org_id').notNull(),
    itemId: uuid('item_id').notNull(),
    warehouseId: uuid('warehouse_id').notNull(),
    entryId: uuid('entry_id').notNull(),
    qtyDelta: numeric('qty_delta').notNull(),
    qtyAfter: numeric('qty_after').notNull(),
    valuationRate: numeric('valuation_rate').notNull(),
    valueDelta: numeric('value_delta').notNull(),
    postedAt: timestamp('posted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('stk_ledger_org_item_posted_idx').on(t.orgId, t.itemId, t.postedAt),
    index('stk_ledger_entry_idx').on(t.entryId),
  ],
);

/** Rebuildable cache — PK doubles as the natural lookup index. */
export const stkBins = pgTable(
  'stk_bins',
  {
    orgId: text('org_id').notNull(),
    itemId: uuid('item_id').notNull(),
    warehouseId: uuid('warehouse_id').notNull(),
    qty: numeric('qty').notNull().default('0'),
    valuationRate: numeric('valuation_rate').notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.itemId, t.warehouseId] })],
);

/**
 * P5.1 interconnect: fin_product (service/product sold) → stk_items consumed
 * per unit sold/performed. Completes the catalog triangle
 * sched_event_types.product_id → fin_products ← stk_items.fin_product_id.
 * Companion migration: supabase/migrations/20260703160000_stock_consumption.sql.
 * Design: specs/hub-erp-roadmap/P5.1-stock-interconnect-seed.md §D1/D2.
 */
export const stkConsumption = pgTable(
  'stk_consumption',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id').notNull(),
    /** Soft ref → fin_products (sold service/product); no FK — cross-schema, same
     *  soft-ref convention as stkItems.finProductId above. */
    finProductId: uuid('fin_product_id').notNull(),
    itemId: uuid('item_id')
      .notNull()
      .references(() => stkItems.id, { onDelete: 'cascade' }),
    qtyPerUnit: numeric('qty_per_unit').notNull(),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('stk_consumption_org_product_item_uniq').on(t.orgId, t.finProductId, t.itemId),
    index('stk_consumption_org_product_idx').on(t.orgId, t.finProductId),
  ],
);

/**
 * Consumption accruals — potential (committed) spend vs realized spend.
 * A booking accrues expected consumption at creation ('open'), realizes into a
 * posted stk_entry at completion, or releases on cancel/no-show. Parallel to
 * the real ledger; NEVER a ledger writer.
 * Companion migration: supabase/migrations/20260705230000_stock_accruals.sql.
 * Design: docs/superpowers/specs/2026-07-05-consumption-accrual-scheduling-stock-design.md.
 */
export const stkAccruals = pgTable(
  'stk_accruals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id').notNull(),
    /** 'booking' today; 'order' later. Manual service issues (createServiceIssue,
     *  via the /api/gateway/actions/stock-issue-from-service action) never accrue. */
    source: text('source').notNull(),
    sourceId: uuid('source_id').notNull(),
    /** Soft ref → fin_products (the sold service that drove the accrual). */
    finProductId: uuid('fin_product_id'),
    itemId: uuid('item_id')
      .notNull()
      .references(() => stkItems.id, { onDelete: 'cascade' }),
    warehouseId: uuid('warehouse_id')
      .notNull()
      .references(() => stkWarehouses.id),
    /** Expected, consumption uom (what the gauge edits). */
    qtyConsumption: numeric('qty_consumption').notNull(),
    /** Expected, stock uom (server-converted via unitsPerStockUom). */
    qty: numeric('qty').notNull(),
    /** Moving-avg cost snapshot at accrual time. */
    estUnitCost: numeric('est_unit_cost').notNull().default('0'),
    estValue: numeric('est_value').notNull().default('0'),
    /** 'open' | 'realized' | 'released' */
    status: text('status').notNull().default('open'),
    realizedEntryId: uuid('realized_entry_id'),
    realizedQty: numeric('realized_qty'),
    realizedValue: numeric('realized_value'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    realizedAt: timestamp('realized_at', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('stk_accruals_org_source_item_uniq')
      .on(t.orgId, t.source, t.sourceId, t.itemId)
      .where(sql`status <> 'released'`),
    index('stk_accruals_org_status_idx').on(t.orgId, t.status),
    index('stk_accruals_org_item_wh_status_idx').on(t.orgId, t.itemId, t.warehouseId, t.status),
    index('stk_accruals_source_idx').on(t.source, t.sourceId),
  ],
);

/**
 * Item composition DAG (Slice 1b) — "items build products/services".
 * A node with no children is a raw material (owned by the stock module); a node
 * with children is a recipe (owned by POS). Sellability is orthogonal:
 * stk_items.fin_product_id, so ANY node can be sold on its own.
 *
 * COMPOSITION only. Per-order-line configuration (exclude the salt, add a
 * drink) belongs on the order line — encoding it here would mint one item per
 * combination. `optional`/`defaultIncluded`/`choiceGroup` describe what the
 * template ALLOWS; the choice itself is recorded at sale time.
 *
 * Companion migration: supabase/migrations/20260720020000_stk_item_components.sql
 */
export const stkItemComponents = pgTable(
  'stk_item_components',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id').notNull(),
    parentItemId: uuid('parent_item_id')
      .notNull()
      .references(() => stkItems.id, { onDelete: 'cascade' }),
    /** restrict: deleting a material a recipe still uses must fail loudly. */
    childItemId: uuid('child_item_id')
      .notNull()
      .references(() => stkItems.id, { onDelete: 'restrict' }),
    /** Child qty per 1 parent, in the child's consumption uom. */
    qty: numeric('qty').notNull(),
    optional: boolean('optional').notNull().default(false),
    defaultIncluded: boolean('default_included').notNull().default(true),
    /** Edges sharing a tag are alternatives (pick from the set). */
    choiceGroup: text('choice_group'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Name matches what Postgres actually created for the table-level
    // `unique (org_id, parent_item_id, child_item_id)` in the migration — the
    // upsert targets COLUMNS, not this name, so it works either way, but the
    // schema should not describe an index that doesn't exist.
    uniqueIndex('stk_item_components_org_id_parent_item_id_child_item_id_key').on(
      t.orgId,
      t.parentItemId,
      t.childItemId,
    ),
    index('stk_item_components_org_parent_idx').on(t.orgId, t.parentItemId),
    index('stk_item_components_org_child_idx').on(t.orgId, t.childItemId),
  ],
);

/**
 * Spec 124 (F3): immutable correction receipts, ONE table for five kinds. Written once at
 * the end of the correcting transaction; app_ledger holds SELECT/INSERT only (companion
 * migration 20261116193000_stock_corrections.sql carries the CHECK matrix and same-org FKs).
 */
export const stkCorrections = pgTable(
  'stk_corrections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id').notNull(),
    operationKey: uuid('operation_key').notNull(),
    kind: text('kind').notNull(),
    sourceType: text('source_type').notNull(),
    sourceId: uuid('source_id').notNull(),
    sourceEntryId: uuid('source_entry_id'),
    replacementEntryId: uuid('replacement_entry_id'),
    payloadHash: text('payload_hash').notNull(),
    previewHash: text('preview_hash').notNull(),
    reason: text('reason').notNull(),
    /** Historical identity: plain uuid, no profile FK (the receipt outlives the account). */
    actorId: uuid('actor_id').notNull(),
    before: jsonb('before').notNull(),
    intended: jsonb('intended').notNull(),
    after: jsonb('after').notNull(),
    status: text('status').notNull().default('applied'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('stk_corrections_org_operation_key_uniq').on(t.orgId, t.operationKey),
    uniqueIndex('stk_corrections_receipt_chain_source_uniq')
      .on(t.orgId, t.sourceEntryId)
      .where(sql`kind = 'receipt_chain'`),
    index('stk_corrections_org_source_idx').on(t.orgId, t.sourceType, t.sourceId, t.createdAt),
  ],
);

export type StkItem = typeof stkItems.$inferSelect;
export type StkItemComponent = typeof stkItemComponents.$inferSelect;
export type StkWarehouse = typeof stkWarehouses.$inferSelect;
export type StkEntry = typeof stkEntries.$inferSelect;
export type StkEntryLine = typeof stkEntryLines.$inferSelect;
export type StkLedgerRow = typeof stkLedger.$inferSelect;
export type StkBin = typeof stkBins.$inferSelect;
export type StkConsumption = typeof stkConsumption.$inferSelect;
export type StkAccrual = typeof stkAccruals.$inferSelect;
export type StkCorrection = typeof stkCorrections.$inferSelect;
export type NewStkCorrection = typeof stkCorrections.$inferInsert;
