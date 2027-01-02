import { StaleWriteError, staleGuard, nextWriteTimestamp } from './errors';
import { and, asc, desc, eq, getTableColumns, inArray, isNull, ne, sql } from 'drizzle-orm';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { appModules } from '$server/db/pg-modules-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { memoRequest } from '$server/db/request-memo';
import { nextSerialId } from './naming-series';
import { recordAudit, recordAuditInTx } from './activity.service';
import { lockNavigationPolicy } from './nav-policy-lock';
import { registerNotifCandidateSource } from './notif.service';
import { lowStockInTx } from './stock-low';
import {
  consumeUnlockInTx,
  hasLockPolicyRow,
  lockRefusalError,
  personActor,
  recordLockFor,
} from './record-locks.service';
import { CorrectionError } from './stock-corrections.logic';
import {
  checkpointBookingFacts,
  checkpointsForBins,
  recordSkips,
  stockCheckpointsEnabled,
  type StockCheckpointSkip,
} from './stock-checkpoints';
import { settleCheckpointBookingAccruals } from './stock-booking-settlement';
import { issuedAtSaleOf, liveSaleMarkInTx } from './pos/sale-appointments';
import { clearSaleShortageInTx, restoreSaleShortageInTx } from './pos/sale-shortage';
import { markIssueCancelledInTx } from './stock-shortage';
import { emitHubEvent } from '$server/events/emit';
import { stockReportBins } from '$server/db/pg-schema/stock-cost';
import { listOperationalReversalLegs, rebuildOperationalBinsInTx } from './stock-cost-operational';
import { StockDecimal, stockDecimal } from './stock-exact-decimal';
import { exactStockStep } from './stock-cost-replay.logic';
import {
  stkItems,
  stkWarehouses,
  stkEntries,
  stkEntryLines,
  stkLedger,
  stkBins,
  stkCounts,
  stkCheckpointSkips,
  stkAccruals,
  stkConsumption,
  stkItemComponents,
  type StkItem,
  type StkItemComponent,
  type StkWarehouse,
  type StkEntry,
  type StkEntryLine,
  type StkBin,
  type StkLedgerRow,
  type StkConsumption,
} from '$server/db/pg-schema/stock';
import { finInvoices, finInvoiceItems, finProducts } from '$server/db/pg-finance-schema';
import {
  ENTRY_TYPES,
  type StockDailyFlow,
  type EntryType,
  type BinState,
  EMPTY_BIN,
  applyLedgerDelta,
  RESIDUAL_EPS,
  computeLegValue,
  wouldGoNegative,
  validateEntryLine,
  validateExchange,
  splitExchangeValue,
  expandLine,
  wouldCreateCycle,
  replayBins,
  binKey,
  consumptionToStockQty,
  edgesByParent,
  explodeToStockLeaves,
  round4,
  validateItemUomConfig,
  wouldCreateComponentCycle,
  type ComponentEdge,
  type LedgerReplayRow,
} from './stock.logic';

export class StockError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    /** Machine-readable facts for the client's own message (e.g. negative_stock: item, onHand, requested). */
    public readonly details?: Record<string, string | number>,
  ) {
    super(message);
    this.name = 'StockError';
  }
}

export interface Actor {
  id: string | null;
  name: string | null;
}

// ponytail: allow_negative_stock is hardcoded off in v1. The plan calls it an
// "org setting", but there's no per-org business-config store outside the six
// stk_* tables this module is scoped to, and nobody's asked to override it
// yet. Upgrade: an app_modules-style stk_org_settings(org_id pk,
// allow_negative_stock) table when a real org needs the override.
const ALLOW_NEGATIVE_STOCK_V1 = false;

// ── Items ────────────────────────────────────────────────────────────────────

/**
 * Default flipped to INCLUDE archived (spec 2026-09-28 Bundle F #5 followup):
 * most callers resolve labels for historical rows (ledger, entries, invoice
 * detail) where a silently-vanishing archived item is the worse failure mode.
 * Pickers pass `includeArchived: false` explicitly to opt OUT.
 */
export function listItems(
  ctx: CoreCtx,
  opts: { includeArchived?: boolean } = {},
): Promise<StkItem[]> {
  return withOrgCore(ctx, (tx) => {
    const conds = [eq(stkItems.orgId, ctx.tenantId)];
    if (opts.includeArchived === false) conds.push(isNull(stkItems.archivedAt));
    return tx
      .select()
      .from(stkItems)
      .where(and(...conds))
      .orderBy(asc(stkItems.name));
  });
}

/** Bulk archive/restore (spec Bundle C #5) — a stocked-but-archived item keeps
 *  its bins/ledger rows; it only drops out of `listItems`'s default result
 *  (pickers, the active list) until `includeArchived` is passed. No stock
 *  guard like `updateWarehouse`'s — the owner wants archive to work as a plain
 *  bulk action regardless of qty on hand. */
export async function archiveItems(
  ctx: CoreCtx,
  ids: string[],
  archived: boolean,
): Promise<number> {
  if (ids.length === 0) return 0;
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .update(stkItems)
      .set({
        archivedAt: archived ? new Date() : null,
        updatedAt: nextWriteTimestamp(stkItems.updatedAt),
      })
      .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, ids)))
      .returning({ id: stkItems.id });
    return rows.length;
  });
}

// ── Item composition DAG (Slice 1b) ─────────────────────────────────────────

export interface ComponentRow {
  id: string;
  parentItemId: string;
  childItemId: string;
  childCode: string;
  childName: string;
  childUom: string;
  qty: number;
  optional: boolean;
  defaultIncluded: boolean;
  choiceGroup: string | null;
  note: string | null;
}

/** Every edge in the org's graph — the whole-graph shape the cycle check and
 *  the recursive rollup both need (a single item's children is not enough to
 *  know whether an edge closes a loop). */
/** GET-only memoisation (brief-debloat-c §3): the whole org's recipe/BOM
 *  graph is re-read up to 4× per request (catalog's own load + per-product
 *  availability helpers) — a no-op passthrough outside a GET. */
export function listAllComponentEdges(ctx: CoreCtx): Promise<ComponentEdge[]> {
  return memoRequest(`component-edges:${ctx.tenantId}`, () =>
    withOrgCore(ctx, (tx) => listAllComponentEdgesInTx(tx, ctx)),
  );
}

export async function listAllComponentEdgesInTx(
  tx: CoreTx,
  ctx: CoreCtx,
): Promise<ComponentEdge[]> {
  const rows = await tx
    .select({
      parentItemId: stkItemComponents.parentItemId,
      childItemId: stkItemComponents.childItemId,
      qty: stkItemComponents.qty,
    })
    .from(stkItemComponents)
    .where(eq(stkItemComponents.orgId, ctx.tenantId));
  return rows.map((r) => ({
    parentItemId: r.parentItemId,
    childItemId: r.childItemId,
    qty: Number(r.qty),
  }));
}

/** One item's direct children, joined to the child item for display. */
export function listComponents(ctx: CoreCtx, parentItemId: string): Promise<ComponentRow[]> {
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .select({
        id: stkItemComponents.id,
        parentItemId: stkItemComponents.parentItemId,
        childItemId: stkItemComponents.childItemId,
        childCode: stkItems.code,
        childName: stkItems.name,
        childUom: stkItems.uom,
        qty: stkItemComponents.qty,
        optional: stkItemComponents.optional,
        defaultIncluded: stkItemComponents.defaultIncluded,
        choiceGroup: stkItemComponents.choiceGroup,
        note: stkItemComponents.note,
      })
      .from(stkItemComponents)
      .innerJoin(stkItems, eq(stkItems.id, stkItemComponents.childItemId))
      .where(
        and(
          eq(stkItemComponents.orgId, ctx.tenantId),
          eq(stkItemComponents.parentItemId, parentItemId),
        ),
      )
      .orderBy(asc(stkItems.name));
    return rows.map((r) => ({ ...r, qty: Number(r.qty) }));
  });
}

export interface SetComponentInput {
  parentItemId: string;
  childItemId: string;
  qty: number;
  optional?: boolean;
  defaultIncluded?: boolean;
  choiceGroup?: string | null;
  note?: string | null;
}

/**
 * Upsert one edge, rejecting anything that would close a loop.
 *
 * The check runs against the WHOLE graph, not just the parent's children: an
 * edge is only safe if the child cannot already reach the parent by any path.
 * Read-then-write is not atomic, so a concurrent pair of edges could in
 * principle still race into a cycle — `rollupItemCost` carries a path guard so
 * that degrades to a wrong number, never a hung request.
 * ponytail: a serialized transaction here would cost every write to defend
 * against a race nobody has hit; revisit if recipes ever get bulk-imported.
 */
export async function setComponent(
  ctx: CoreCtx,
  input: SetComponentInput,
  actor: Actor,
): Promise<StkItemComponent> {
  if (!(input.qty > 0)) throw new StockError('qty must be greater than 0', 'invalid_qty');
  const edges = await listAllComponentEdges(ctx);
  // Ignore the edge being replaced — re-saving an existing edge is not a cycle.
  const others = edges.filter(
    (e) => !(e.parentItemId === input.parentItemId && e.childItemId === input.childItemId),
  );
  if (wouldCreateComponentCycle(others, input.parentItemId, input.childItemId)) {
    throw new StockError('that would make the recipe contain itself', 'component_cycle');
  }

  const row = await withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const [r] = await tx
      .insert(stkItemComponents)
      .values({
        orgId: ctx.tenantId,
        parentItemId: input.parentItemId,
        childItemId: input.childItemId,
        qty: String(input.qty),
        optional: input.optional ?? false,
        defaultIncluded: input.defaultIncluded ?? true,
        choiceGroup: input.choiceGroup ?? null,
        note: input.note ?? null,
      })
      .onConflictDoUpdate({
        target: [
          stkItemComponents.orgId,
          stkItemComponents.parentItemId,
          stkItemComponents.childItemId,
        ],
        set: {
          qty: String(input.qty),
          optional: input.optional ?? false,
          defaultIncluded: input.defaultIncluded ?? true,
          choiceGroup: input.choiceGroup ?? null,
          note: input.note ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();
    return r;
  });
  await recordAudit(ctx, {
    refType: 'stk_item_component',
    refId: row.id,
    op: 'update',
    changes: [{ field: 'qty', label: 'Component qty', old: null, new: String(input.qty) }],
    actor,
  });
  return row;
}

export async function removeComponent(ctx: CoreCtx, id: string, actor: Actor): Promise<boolean> {
  const deleted = await withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const rows = await tx
      .delete(stkItemComponents)
      .where(and(eq(stkItemComponents.id, id), eq(stkItemComponents.orgId, ctx.tenantId)))
      .returning({ id: stkItemComponents.id });
    return rows.length > 0;
  });
  if (deleted) {
    await recordAudit(ctx, {
      refType: 'stk_item_component',
      refId: id,
      op: 'delete',
      changes: [{ field: 'component', label: 'Component', old: id, new: null }],
      actor,
    });
  }
  return deleted;
}

export interface ItemSupplyInfo {
  /** Posted unit cost of the most recent uncancelled receipt, in stock UOM. */
  lastRestockCost: number;
  lastRestockAt: string;
  supplierName: string | null;
}

/**
 * Supply-side facts per item, keyed by item id (#12). Kept OUT of `listItems`
 * on purpose — that one is also loaded by the POS sellable wizard, which has no
 * use for procurement data.
 *
 * Last restock cost is DERIVED, never stored: `value_delta / qty_delta` of the
 * most recent positive posted receipt movement is its acquisition snapshot.
 * The historical cost comparison does not rewrite it. (`valuation_rate` would be wrong here — it is the resulting moving
 * average after the receipt, not what this delivery cost.) Storing it would be
 * a denormalised copy free to drift from the ledger.
 */
export function itemSupplyInfo(ctx: CoreCtx): Promise<Map<string, ItemSupplyInfo>> {
  return withOrgCore(ctx, async (tx) => {
    const rows = (await tx.execute(sql`
      select l.item_id,
             (l.value_delta / nullif(l.qty_delta, 0))::float8 as rate,
             l.posted_at,
             p.name as supplier_name
      from (
        -- Only registered purchases count: a canje's incoming value, a found-stock adjustment,
        -- a transfer leg or a cancel reversal is not what a delivery cost.
        select distinct on (sl.item_id) sl.item_id, sl.value_delta, sl.qty_delta, sl.posted_at, sl.entry_id
        from stk_ledger sl
        join stk_entries se on se.id = sl.entry_id and se.org_id = ${ctx.tenantId}
          and se.type = 'receipt' and se.status = 'submitted'
        where sl.org_id = ${ctx.tenantId} and sl.qty_delta > 0
        order by sl.item_id, sl.posted_at desc, sl.id desc
      ) l
      left join stk_entries e on e.id = l.entry_id and e.org_id = ${ctx.tenantId}
      left join parties p on p.id = e.party_id and p.org_id = ${ctx.tenantId}
    `)) as unknown as Array<{
      item_id: string;
      rate: number | null;
      posted_at: string;
      supplier_name: string | null;
    }>;

    const out = new Map<string, ItemSupplyInfo>();
    for (const r of rows) {
      if (r.rate == null) continue; // qty_delta 0 → not a real receipt
      out.set(String(r.item_id), {
        lastRestockCost: round4(Number(r.rate)),
        lastRestockAt: String(r.posted_at),
        supplierName: r.supplier_name ?? null,
      });
    }
    return out;
  });
}

export interface ItemOnHandInfo {
  qtyOnHand: number;
  /** Σ(bin.qty × bin.valuationRate) across warehouses — what's on hand is worth, as posted. */
  value: number;
  /** The part of `qtyOnHand` outside the default warehouse, named per warehouse. */
  elsewhere: { warehouse: string; qty: number }[];
}

/**
 * On-hand quantity + valuation per item, summed across every warehouse bin
 * (already in the item's stock uom — `stk_bins.qty` is never a
 * consumption-uom value) in one query. Feeds the items list's On-hand /
 * Value columns; kept out of `listItems` for the
 * same reason as `itemSupplyInfo` above. `elsewhere` stays empty without a
 * `defaultWarehouseId`.
 */
export function itemOnHandInfo(
  ctx: CoreCtx,
  defaultWarehouseId: string | null = null,
): Promise<Map<string, ItemOnHandInfo>> {
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .select({
        itemId: stockReportBins.itemId,
        onHand: sql<string>`coalesce(sum(${stockReportBins.qty}), 0)`,
        value: sql<string>`coalesce(sum(${stockReportBins.qty} * ${stockReportBins.valuationRate}), 0)`,
        elsewhere: sql<ItemOnHandInfo['elsewhere']>`coalesce(
          jsonb_agg(jsonb_build_object('warehouse', ${stkWarehouses.name}, 'qty', ${stockReportBins.qty})
            order by ${stkWarehouses.name})
          filter (where ${stockReportBins.qty} <> 0 and ${stockReportBins.warehouseId} <> ${defaultWarehouseId}::uuid),
          '[]'::jsonb)`,
      })
      .from(stockReportBins)
      .innerJoin(stkWarehouses, eq(stkWarehouses.id, stockReportBins.warehouseId))
      .where(eq(stockReportBins.orgId, ctx.tenantId))
      .groupBy(stockReportBins.itemId);
    return new Map(
      rows.map((r) => [
        r.itemId,
        { qtyOnHand: Number(r.onHand), value: Number(r.value), elsewhere: r.elsewhere },
      ]),
    );
  });
}

/** Items at or below their reorder level, by the one rule in `lowStockInTx`. */
export async function listLowStock(ctx: CoreCtx) {
  const rows = await withOrgCore(ctx, (tx) => lowStockInTx(tx, ctx.tenantId));
  return rows.map((r) => ({ ...r, qty: Number(r.qty), reorderLevel: Number(r.reorderLevel) }));
}

export interface ItemUomInfo {
  itemId: string;
  uom: string;
  consumptionUom: string | null;
  unitsPerStockUom: number | null;
  subunitsPerStockUom: number | null;
  diagramEnabled: boolean;
}

/** Per-item uom/conversion fields, keyed for merging onto bin/ledger rows that
 *  only carry an itemId (the gateway `stock` query's `levels` mode). */
export async function getItemUomInfo(ctx: CoreCtx, itemIds: string[]): Promise<ItemUomInfo[]> {
  if (!itemIds.length) return [];
  return withOrgCore(ctx, (tx) => getItemUomInfoInTx(tx, ctx, itemIds));
}

export async function getItemUomInfoInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  itemIds: string[],
): Promise<ItemUomInfo[]> {
  const rows = await tx
    .select({
      itemId: stkItems.id,
      uom: stkItems.uom,
      consumptionUom: stkItems.consumptionUom,
      unitsPerStockUom: stkItems.unitsPerStockUom,
      subunitsPerStockUom: stkItems.subunitsPerStockUom,
      diagramEnabled: stkItems.diagramEnabled,
    })
    .from(stkItems)
    .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, itemIds)));
  return rows.map((r) => ({
    ...r,
    unitsPerStockUom: r.unitsPerStockUom == null ? null : Number(r.unitsPerStockUom),
    subunitsPerStockUom: r.subunitsPerStockUom == null ? null : Number(r.subunitsPerStockUom),
  }));
}

export type NewItemInput = Omit<
  typeof stkItems.$inferInsert,
  'id' | 'orgId' | 'createdAt' | 'updatedAt'
>;

export async function createItem(ctx: CoreCtx, input: NewItemInput): Promise<StkItem> {
  return withOrgCore(ctx, (tx) => createItemInTx(tx, ctx, input));
}

export async function createItemInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: NewItemInput,
): Promise<StkItem> {
  const err = validateItemUomConfig({
    consumptionUom: input.consumptionUom ?? null,
    unitsPerStockUom: input.unitsPerStockUom == null ? null : Number(input.unitsPerStockUom),
  });
  if (err) throw new StockError(err, 'invalid_uom_config');
  const [row] = await tx
    .insert(stkItems)
    .values({ ...input, orgId: ctx.tenantId })
    .returning();
  return row;
}

export async function updateItem(
  ctx: CoreCtx,
  id: string,
  patch: Partial<NewItemInput>,
  expectedUpdatedAt?: Date,
): Promise<StkItem | null> {
  return withOrgCore(ctx, async (tx) => {
    // Only a stock-rule change (UOM conversion / bridge) can race a correction's rule snapshot.
    if (
      'uom' in patch ||
      'consumptionUom' in patch ||
      'unitsPerStockUom' in patch ||
      'isStockItem' in patch
    )
      await lockStockWrite(tx, ctx);
    const [cur] = await tx
      .select()
      .from(stkItems)
      .where(and(eq(stkItems.id, id), eq(stkItems.orgId, ctx.tenantId)));
    if (!cur) return null;
    // Merge over the current row — a PATCH only sends the fields it's changing,
    // so the cross-field rule must be checked against the RESULTING config, not
    // just the patch in isolation (e.g. setting consumptionUom alone is fine
    // when unitsPerStockUom was already set on a prior PATCH).
    const consumptionUom =
      patch.consumptionUom === undefined ? cur.consumptionUom : patch.consumptionUom;
    const unitsPerStockUomRaw =
      patch.unitsPerStockUom === undefined ? cur.unitsPerStockUom : patch.unitsPerStockUom;
    const err = validateItemUomConfig({
      consumptionUom,
      unitsPerStockUom: unitsPerStockUomRaw == null ? null : Number(unitsPerStockUomRaw),
    });
    if (err) throw new StockError(err, 'invalid_uom_config');
    const [row] = await tx
      .update(stkItems)
      .set({ ...patch, updatedAt: nextWriteTimestamp(stkItems.updatedAt) })
      .where(
        and(
          eq(stkItems.id, id),
          eq(stkItems.orgId, ctx.tenantId),
          staleGuard(stkItems.updatedAt, expectedUpdatedAt),
        ),
      )
      .returning();
    if (!row) {
      const [current] = await tx
        .select()
        .from(stkItems)
        .where(and(eq(stkItems.id, id), eq(stkItems.orgId, ctx.tenantId)));
      if (current) throw new StaleWriteError(current);
    }
    return row ?? null;
  });
}

// ── Warehouses ───────────────────────────────────────────────────────────────

export function listWarehouses(
  ctx: CoreCtx,
  opts: { includeArchived?: boolean } = {},
): Promise<StkWarehouse[]> {
  return withOrgCore(ctx, (tx) => {
    const conds = [eq(stkWarehouses.orgId, ctx.tenantId)];
    if (!opts.includeArchived) conds.push(isNull(stkWarehouses.archivedAt));
    return tx
      .select()
      .from(stkWarehouses)
      .where(and(...conds))
      .orderBy(asc(stkWarehouses.name));
  });
}

export type NewWarehouseInput = { name: string; parentId?: string | null; isDefault?: boolean };

export async function createWarehouse(
  ctx: CoreCtx,
  input: NewWarehouseInput,
): Promise<StkWarehouse> {
  return withOrgCore(ctx, async (tx) => {
    if (input.parentId) {
      const [parent] = await tx
        .select({ id: stkWarehouses.id })
        .from(stkWarehouses)
        .where(and(eq(stkWarehouses.id, input.parentId), eq(stkWarehouses.orgId, ctx.tenantId)));
      if (!parent) throw new StockError('parent warehouse not found', 'parent_not_found');
    }
    const [row] = await tx
      .insert(stkWarehouses)
      .values({ orgId: ctx.tenantId, name: input.name, parentId: input.parentId ?? null })
      .returning();
    return row;
  });
}

export async function updateWarehouse(
  ctx: CoreCtx,
  id: string,
  patch: Partial<NewWarehouseInput> & { archived?: boolean },
): Promise<StkWarehouse | null> {
  return withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const { archived, ...rest } = patch;
    if (rest.parentId !== undefined && rest.parentId !== null) {
      const all = await tx
        .select({ id: stkWarehouses.id, parentId: stkWarehouses.parentId })
        .from(stkWarehouses)
        .where(eq(stkWarehouses.orgId, ctx.tenantId));
      if (wouldCreateCycle(all, id, rest.parentId))
        throw new StockError('would create a cycle in the warehouse tree', 'cycle');
    }
    const [cur] = await tx
      .select({ isDefault: stkWarehouses.isDefault, archivedAt: stkWarehouses.archivedAt })
      .from(stkWarehouses)
      .where(and(eq(stkWarehouses.id, id), eq(stkWarehouses.orgId, ctx.tenantId)));
    if (!cur) return null;
    if (rest.isDefault === true && (archived ?? cur.archivedAt != null))
      throw new StockError(
        'an archived warehouse cannot be the default. Restore it first.',
        'warehouse_archived',
      );
    if (archived === true) {
      if (cur.isDefault)
        throw new StockError('cannot archive the default warehouse', 'default_warehouse');
      const [stock] = await tx
        .select({ total: sql<string>`coalesce(sum(${stkBins.qty}), 0)` })
        .from(stkBins)
        .where(and(eq(stkBins.orgId, ctx.tenantId), eq(stkBins.warehouseId, id)));
      if (Number(stock?.total ?? 0) !== 0)
        throw new StockError('cannot archive a warehouse that still has stock', 'has_stock');
      const [child] = await tx
        .select({ id: stkWarehouses.id })
        .from(stkWarehouses)
        .where(
          and(
            eq(stkWarehouses.orgId, ctx.tenantId),
            eq(stkWarehouses.parentId, id),
            isNull(stkWarehouses.archivedAt),
          ),
        );
      if (child)
        throw new StockError(
          'cannot archive a warehouse with active sub-warehouses',
          'has_children',
        );
    }
    if (rest.isDefault === true) {
      // Partial unique index on (org_id) WHERE is_default rejects a second
      // default in the same org — clear the existing one first, same tx.
      await tx
        .update(stkWarehouses)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(and(eq(stkWarehouses.orgId, ctx.tenantId), eq(stkWarehouses.isDefault, true)));
    }
    const [row] = await tx
      .update(stkWarehouses)
      .set({
        ...rest,
        ...(archived !== undefined ? { archivedAt: archived ? new Date() : null } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(stkWarehouses.id, id), eq(stkWarehouses.orgId, ctx.tenantId)))
      .returning();
    return row ?? null;
  });
}

// ── Entries (draft CRUD) ─────────────────────────────────────────────────────

export interface NewEntryLineInput {
  itemId: string;
  qty: number;
  uom?: string | null;
  rate?: number | null;
  fromWarehouseId?: string | null;
  toWarehouseId?: string | null;
}

export interface NewEntryInput {
  type: EntryType;
  partyId?: string | null;
  note?: string | null;
  lines: NewEntryLineInput[];
  /** Free-form audit facts about the entry (e.g. the currency the rates were
   *  typed in and the FX rate that converted them). Never read by valuation. */
  metadata?: Record<string, unknown>;
}

function isEntryType(t: string): t is EntryType {
  return (ENTRY_TYPES as readonly string[]).includes(t);
}

export function listEntries(
  ctx: CoreCtx,
  filters: { status?: string; type?: string; partyId?: string } = {},
): Promise<StkEntry[]> {
  return withOrgCore(ctx, (tx) => {
    const conds = [eq(stkEntries.orgId, ctx.tenantId)];
    if (filters.status) conds.push(eq(stkEntries.status, filters.status));
    if (filters.type) conds.push(eq(stkEntries.type, filters.type));
    if (filters.partyId) conds.push(eq(stkEntries.partyId, filters.partyId));
    return tx
      .select()
      .from(stkEntries)
      .where(and(...conds))
      .orderBy(desc(stkEntries.createdAt));
  });
}

export function getEntry(
  ctx: CoreCtx,
  id: string,
): Promise<{ entry: StkEntry; lines: StkEntryLine[] } | null> {
  return withOrgCore(ctx, (tx) => getEntryInTx(tx, ctx, id));
}

/** Same-transaction read (optionally `FOR UPDATE` on the header) for writers that already hold the gate pair. */
export async function getEntryInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  opts: { forUpdate?: boolean } = {},
): Promise<{ entry: StkEntry; lines: StkEntryLine[] } | null> {
  const q = tx
    .select()
    .from(stkEntries)
    .where(and(eq(stkEntries.id, id), eq(stkEntries.orgId, ctx.tenantId)));
  const [entry] = opts.forUpdate ? await q.for('update') : await q;
  if (!entry) return null;
  const lines = await tx
    .select()
    .from(stkEntryLines)
    .where(eq(stkEntryLines.entryId, id))
    .orderBy(asc(stkEntryLines.lineNo));
  return { entry, lines };
}

function linesToRows(orgId: string, entryId: string, lines: NewEntryLineInput[]) {
  return lines.map((l, i) => ({
    orgId,
    entryId,
    itemId: l.itemId,
    qty: String(l.qty),
    uom: l.uom ?? null,
    rate: l.rate == null ? null : String(l.rate),
    fromWarehouseId: l.fromWarehouseId ?? null,
    toWarehouseId: l.toWarehouseId ?? null,
    lineNo: i,
  }));
}

// ── Same-transaction stock seams (spec 124, contracts/transaction-protocol.md) ─────────

declare const stockWriteGuardBrand: unique symbol;
/** Opaque proof that this transaction holds stock-v1 AND the org authority lock. */
export type StockWriteGuard = { readonly [stockWriteGuardBrand]: true };
const guardOwners = new WeakMap<object, { tx: CoreTx; orgId: string }>();

export interface BinIdentity {
  itemId: string;
  warehouseId: string;
}
export interface LockedBins {
  readonly orgId: string;
  readonly keys: readonly BinIdentity[];
  /** Existing `binKey` spelling; mutated in place by each posting leg. */
  readonly states: Map<string, BinState>;
}
export interface StockPostingOptions {
  /** Preallocated replacement UUID, validated before insert. */
  readonly entryId?: string;
  /** Server/approved manifest only; normal callers use now. */
  readonly postedAt?: Date;
  /** The original movement's time for the new half of a stock correction. */
  readonly physicalAt?: Date;
  /** Only a receipt replacement whose quantity is unchanged in these bins may pass this. */
  readonly checkpointExemptBins?: ReadonlySet<string>;
  readonly bins?: LockedBins;
  /** Spec 140: refuse when the organization's lock policy holds this receipt (the public cancel sets it; corrections check their own). */
  readonly checkRecordLock?: boolean;
}
export interface SubmitEntryOptions extends StockPostingOptions {
  /** Default false: a non-draft entry refuses `not_draft`. */
  readonly acceptSubmitted?: boolean;
  readonly expectedInvoice?: { invoiceId: string; lines: string[] };
  /** A displayed no-deduction promise must never turn into a deduction on submit. */
  readonly expectedCheckpointItems?: readonly string[];
}

/**
 * First SQL of every participating stock write: the per-org stock gate, then the existing org
 * authority lock (same key the authority writers take), both transaction-scoped and held to
 * commit. Authority-only writers take the second lock alone, never the first after it.
 */
export async function lockStockWrite(tx: CoreTx, ctx: CoreCtx): Promise<StockWriteGuard> {
  const orgId = ctx.tenantId.toLowerCase();
  await tx.execute(
    sql`select set_config('app.stk_cost_projection_v3', ${orgId}, true)
      from (select pg_advisory_xact_lock(hashtextextended('minion:stock-write:v1:' || ${orgId}::text, 0))) gate`,
  );
  await lockNavigationPolicy(tx, ctx.tenantId);
  const guard = {} as StockWriteGuard;
  guardOwners.set(guard, { tx, orgId: ctx.tenantId });
  return guard;
}

/** Throws unless `guard` was issued by `lockStockWrite` for THIS transaction and organization. */
export function assertStockWriteGuard(tx: CoreTx, ctx: CoreCtx, guard: StockWriteGuard): void {
  const owner = guardOwners.get(guard);
  if (!owner || owner.tx !== tx || owner.orgId !== ctx.tenantId)
    throw new StockError('stock write guard does not belong to this transaction', 'guard_mismatch');
}

/**
 * Reads module state straight from the passed transaction (no cache, absent row = enabled, never
 * a placeholder insert). A present `false` row refuses before effects.
 */
export async function assertStockModulesEnabledInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  moduleIds: readonly ('stock' | 'pos' | 'finances')[],
): Promise<void> {
  assertStockWriteGuard(tx, ctx, guard);
  const rows = await tx
    .select({ moduleId: appModules.moduleId, enabled: appModules.enabled })
    .from(appModules)
    .where(and(eq(appModules.orgId, ctx.tenantId), inArray(appModules.moduleId, [...moduleIds])));
  const off = rows.find((r) => r.enabled === false);
  if (off) throw new StockError(`module ${off.moduleId} is disabled`, 'module_disabled');
}

/** Sorted, deduplicated `FOR UPDATE` of the existing bin rows; a missing bin is EMPTY_BIN, never a placeholder. */
export async function lockBinsInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  keys: readonly BinIdentity[],
): Promise<LockedBins> {
  assertStockWriteGuard(tx, ctx, guard);
  const unique = new Map(keys.map((k) => [binKey(k.itemId, k.warehouseId), k]));
  const ordered = [...unique.keys()].sort();
  return {
    orgId: ctx.tenantId,
    keys: ordered.map((k) => unique.get(k)!),
    states: await lockBins(tx, ctx.tenantId, ordered),
  };
}

/** The locked bin states one posting leg needs: the caller's shared context (extended with any missing key) or a fresh lock. */
async function legBins(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  keys: Set<string>,
  provided?: LockedBins,
): Promise<Map<string, BinState>> {
  const parse = (k: string): BinIdentity => {
    const [itemId, warehouseId] = k.split(':');
    return { itemId, warehouseId };
  };
  if (!provided) return (await lockBinsInTx(tx, ctx, guard, [...keys].map(parse))).states;
  if (provided.orgId !== ctx.tenantId)
    throw new StockError('locked bins belong to another organization', 'guard_mismatch');
  const missing = [...keys].filter((k) => !provided.states.has(k));
  if (missing.length) {
    const extra = await lockBinsInTx(tx, ctx, guard, missing.map(parse));
    for (const [k, v] of extra.states) provided.states.set(k, v);
    const own = lockedExactBins.get(provided.states);
    for (const [k, v] of lockedExactBins.get(extra.states) ?? []) own?.set(k, v);
  }
  return provided.states;
}

/** An approved posting time may not precede the newest ledger row of the affected bins, nor lie in the future. */
async function assertPostedAtAdmissible(
  tx: CoreTx,
  orgId: string,
  postedAt: Date,
  keys: Iterable<string>,
): Promise<void> {
  const pairs = [...keys].map((k) => k.split(':'));
  const latest = pairs.length
    ? ((await tx.execute(sql`
        select max(posted_at) as latest from (
          select distinct on (item_id, warehouse_id) posted_at
            from stk_ledger
           where org_id = ${orgId}
             and (item_id, warehouse_id) in (${sql.join(
               pairs.map(([i, w]) => sql`(${i}::uuid, ${w}::uuid)`),
               sql`, `,
             )})
           order by item_id, warehouse_id, id desc) t`)) as unknown as Array<{
        latest: string | Date | null;
      }>)
    : [];
  const [clock] = (await tx.execute(sql`select clock_timestamp() as now`)) as unknown as Array<{
    now: string | Date;
  }>;
  const newest = latest[0]?.latest ? new Date(latest[0].latest) : null;
  if ((newest && postedAt < newest) || (clock && postedAt > new Date(clock.now)))
    throw new StockError('posting time is out of order', 'posted_at_out_of_order');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function createEntryInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  input: NewEntryInput,
  actor: Actor,
  options: StockPostingOptions = {},
): Promise<StkEntry> {
  assertStockWriteGuard(tx, ctx, guard);
  if (!isEntryType(input.type)) throw new StockError('invalid entry type', 'invalid_type');
  if (options.entryId !== undefined && !UUID_RE.test(options.entryId))
    throw new StockError('invalid preallocated entry id', 'invalid_entry_id');
  const [entry] = await tx
    .insert(stkEntries)
    .values({
      ...(options.entryId ? { id: options.entryId } : {}),
      orgId: ctx.tenantId,
      type: input.type,
      status: 'draft',
      partyId: input.partyId ?? null,
      note: input.note ?? null,
      createdBy: actor.id,
      metadata: input.metadata ?? {},
    })
    .returning();
  if (input.lines.length)
    await tx.insert(stkEntryLines).values(linesToRows(ctx.tenantId, entry.id, input.lines));
  return entry;
}

export async function createEntry(
  ctx: CoreCtx,
  input: NewEntryInput,
  actor: Actor,
): Promise<StkEntry> {
  if (!isEntryType(input.type)) throw new StockError('invalid entry type', 'invalid_type');
  return withOrgCore(ctx, async (tx) =>
    createEntryInTx(tx, ctx, await lockStockWrite(tx, ctx), input, actor),
  );
}

export async function updateEntry(
  ctx: CoreCtx,
  id: string,
  input: Partial<NewEntryInput>,
): Promise<StkEntry | null> {
  return withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const [cur] = await tx
      .select()
      .from(stkEntries)
      .where(and(eq(stkEntries.id, id), eq(stkEntries.orgId, ctx.tenantId)))
      .for('update');
    if (!cur) return null;
    if (cur.status !== 'draft')
      throw new StockError('only draft entries can be edited', 'not_draft');
    if (input.type !== undefined && !isEntryType(input.type))
      throw new StockError('invalid entry type', 'invalid_type');

    if (input.type !== undefined || input.partyId !== undefined || input.note !== undefined) {
      await tx
        .update(stkEntries)
        .set({
          type: input.type ?? cur.type,
          partyId: input.partyId === undefined ? cur.partyId : input.partyId,
          note: input.note === undefined ? cur.note : input.note,
          updatedAt: new Date(),
        })
        .where(eq(stkEntries.id, id));
    }
    if (input.lines) {
      await tx.delete(stkEntryLines).where(eq(stkEntryLines.entryId, id));
      if (input.lines.length)
        await tx.insert(stkEntryLines).values(linesToRows(ctx.tenantId, id, input.lines));
    }
    const [row] = await tx.select().from(stkEntries).where(eq(stkEntries.id, id));
    return row;
  });
}

export async function deleteEntry(ctx: CoreCtx, id: string): Promise<boolean> {
  return withOrgCore(ctx, async (tx) => {
    return deleteDraftEntryInTx(tx, ctx, await lockStockWrite(tx, ctx), id);
  });
}

export async function deleteDraftEntryInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  id: string,
): Promise<boolean> {
  assertStockWriteGuard(tx, ctx, guard);
  const [cur] = await tx
    .select({ status: stkEntries.status })
    .from(stkEntries)
    .where(and(eq(stkEntries.id, id), eq(stkEntries.orgId, ctx.tenantId)))
    .for('update');
  if (!cur) return false;
  if (cur.status !== 'draft')
    throw new StockError('only draft entries can be deleted', 'not_draft');
  await tx.delete(stkEntryLines).where(eq(stkEntryLines.entryId, id));
  await tx.delete(stkEntries).where(eq(stkEntries.id, id));
  return true;
}

// ── submit / cancel — the core invariant ────────────────────────────────────

type BinRow = { qty: string; valuationRate: string };

type ExactBinState = { qty: string; rate: string; touched: boolean };
const lockedExactBins = new WeakMap<Map<string, BinState>, Map<string, ExactBinState>>();
const exactResidualFloor = stockDecimal('0.005');

async function lockBins(
  tx: CoreTx,
  orgId: string,
  keys: Iterable<string>,
): Promise<Map<string, BinState>> {
  const out = new Map<string, BinState>();
  const exact = new Map<string, ExactBinState>();
  lockedExactBins.set(out, exact);
  for (const key of [...new Set(keys)].sort()) {
    const [itemId, warehouseId] = key.split(':');
    const [row] = (await tx
      .select({ qty: stkBins.qty, valuationRate: stkBins.valuationRate })
      .from(stkBins)
      .where(
        and(
          eq(stkBins.orgId, orgId),
          eq(stkBins.itemId, itemId),
          eq(stkBins.warehouseId, warehouseId),
        ),
      )
      .for('update')) as BinRow[];
    out.set(
      key,
      row ? { qty: Number(row.qty), rate: Number(row.valuationRate) } : { ...EMPTY_BIN },
    );
    exact.set(key, {
      qty: String(row?.qty ?? '0'),
      rate: String(row?.valuationRate ?? '0'),
      touched: false,
    });
  }
  return out;
}

/** A movement's ledger row, plus a value-only row (qty 0, value = −residual) when the
 *  moving average could not carry the movement's value — keeps Σ value_delta = qty × rate (spec 144). */
function withResidual(
  row: typeof stkLedger.$inferInsert,
  residual: number,
): Array<typeof stkLedger.$inferInsert> {
  if (Math.abs(residual) <= RESIDUAL_EPS) return [row];
  return [row, { ...row, qtyDelta: '0', valueDelta: String(-residual) }];
}

function appendExactLeg(
  bins: Map<string, BinState>,
  key: string,
  row: typeof stkLedger.$inferInsert,
  qd: StockDecimal,
  vd: StockDecimal,
): Array<typeof stkLedger.$inferInsert> {
  const snapshot = lockedExactBins.get(bins);
  const before = snapshot?.get(key);
  if (!snapshot || !before)
    throw new StockError('exact stock basis missing', 'cost_projection_conflict');
  const qty = stockDecimal(before.qty),
    rate = stockDecimal(before.rate);
  // TODO(handoff): no tolerance here, so a bin corrected at 0.19999999999999998 refuses an issue of 0.2.
  // Decide before the first activation: minion-meta proposals/2026-12-07-hub-audited-historical-stock-cost-restatement.md.
  if (qty.plus(qd).sign < 0)
    throw new StockError('insufficient stock for exact movement', 'negative_stock');
  const next = exactStockStep(qty, rate, qd, vd);
  const text = (v: StockDecimal) => {
    const plain = v.toString();
    if (plain.length > 96)
      throw new StockError(
        'movement outside exact stock precision domain',
        'cost_projection_conflict',
      );
    return plain;
  };
  snapshot.set(key, { qty: text(next.qty), rate: text(next.rate), touched: true });
  // Preserve the existing advisory-lock map API used by correction/POS callers.
  // No Number below is persisted or used to price a cost-managed leg.
  bins.set(key, { qty: Number(text(next.qty)), rate: Number(text(next.rate)) });
  const movement = {
    ...row,
    qtyDelta: text(qd),
    qtyAfter: text(next.qty),
    valueDelta: text(vd),
    valuationRate: text(next.rate),
  };
  return next.residual.abs().compare(exactResidualFloor) <= 0
    ? [movement]
    : [movement, { ...movement, qtyDelta: '0', valueDelta: text(next.residual.neg()) }];
}

async function writeBins(
  tx: CoreTx,
  orgId: string,
  bins: Map<string, BinState>,
  only?: Iterable<string>,
): Promise<void> {
  const wanted = only ? new Set(only) : null;
  for (const [key, bin] of bins) {
    if (wanted && !wanted.has(key)) continue;
    const [itemId, warehouseId] = key.split(':');
    const exact = lockedExactBins.get(bins)?.get(key);
    const values = exact?.touched
      ? { qty: exact.qty, valuationRate: exact.rate }
      : { qty: String(bin.qty), valuationRate: String(bin.rate) };
    await tx
      .insert(stkBins)
      .values({ orgId, itemId, warehouseId, ...values })
      .onConflictDoUpdate({
        target: [stkBins.orgId, stkBins.itemId, stkBins.warehouseId],
        set: { ...values, updatedAt: new Date() },
      });
  }
}

/**
 * Submit a draft entry: ONE withOrgCore tx that takes the stock gate pair, locks the entry row +
 * every touched bin (`select ... for update`, sorted), validates lines, computes ledger deltas via
 * stock.logic.ts, enforces the negative-stock guard, writes the append-only ledger, upserts bins,
 * and stamps the naming-series human_id. recordAudit runs in its own tx right after (best-effort,
 * not part of the atomic invariant); `submitEntryInTx` itself never audits.
 */
export async function submitEntry(ctx: CoreCtx, id: string, actor: Actor): Promise<StkEntry> {
  return submitEntryOwning(ctx, id, actor, {});
}

/** Owning wrapper: one transaction, gate first, audit after commit only for a real transition. */
async function submitEntryOwning(
  ctx: CoreCtx,
  id: string,
  actor: Actor,
  options: SubmitEntryOptions,
): Promise<StkEntry> {
  const result = await withOrgCore(ctx, async (tx) => {
    const result = await submitEntryInTx(
      tx,
      ctx,
      await lockStockWrite(tx, ctx),
      id,
      actor,
      options,
    );
    const source = result.entry.metadata as { source?: unknown; sourceId?: unknown };
    if (
      result.transitioned &&
      result.entry.physicalAt &&
      source.source === 'booking' &&
      typeof source.sourceId === 'string'
    )
      await settleCheckpointBookingAccruals(tx, ctx.tenantId, source.sourceId, id);
    return result;
  });
  if (result.transitioned)
    await recordAudit(ctx, {
      refType: 'stk_entry',
      refId: id,
      op: 'workflow',
      changes: [{ field: 'status', label: 'Submit', old: 'draft', new: 'submitted' }],
      actor,
    });
  return result.entry;
}

/** Same-transaction submit. Emits `stock.entry_submitted` once per newly submitted entry. */
export async function submitEntryInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  id: string,
  _actor: Actor,
  options: SubmitEntryOptions = {},
): Promise<{ entry: StkEntry; transitioned: boolean }> {
  assertStockWriteGuard(tx, ctx, guard);
  const orgId = ctx.tenantId;
  const { acceptSubmitted = false, expectedInvoice } = options;
  const [entry] = await tx
    .select()
    .from(stkEntries)
    .where(and(eq(stkEntries.id, id), eq(stkEntries.orgId, orgId)))
    .for('update');
  if (!entry) throw new StockError('entry not found', 'not_found');
  // Recheck under the entry lock: a draft can be edited between its creation
  // transaction and this submission transaction. Never post a changed payload.
  const checkedLines = expectedInvoice
    ? await tx
        .select()
        .from(stkEntryLines)
        .where(and(eq(stkEntryLines.entryId, id), eq(stkEntryLines.orgId, orgId)))
    : undefined;
  if (
    expectedInvoice &&
    (entry.type !== 'issue' ||
      String((entry.metadata as { invoiceId?: unknown }).invoiceId ?? '')
        .trim()
        .toLowerCase() !== expectedInvoice.invoiceId ||
      JSON.stringify(invoiceLineIdentity(checkedLines ?? [])) !==
        JSON.stringify(expectedInvoice.lines))
  )
    throw new StockError('invoice issue changed before submission', 'duplicate_invoice');
  if (acceptSubmitted && entry.status === 'submitted') return { entry, transitioned: false };
  if (entry.status !== 'draft')
    throw new StockError(`entry is ${entry.status}, not draft`, 'not_draft'); // double-submit guard

  const lines =
    checkedLines ??
    // line_no order: a canje's rounding remainder lands on the same incoming line every time.
    (await tx
      .select()
      .from(stkEntryLines)
      .where(eq(stkEntryLines.entryId, id))
      .orderBy(asc(stkEntryLines.lineNo)));
  if (!lines.length) throw new StockError('entry has no lines', 'no_lines');
  if (!isEntryType(entry.type)) throw new StockError('invalid entry type', 'invalid_type');
  const type = entry.type;

  const itemIds = [...new Set(lines.map((l) => l.itemId))];
  const items = await tx
    .select({
      id: stkItems.id,
      code: stkItems.code,
      name: stkItems.name,
      costManaged: sql<boolean>`exists (select from stk_cost_active_items c where c.org_id=${orgId} and c.item_id=${stkItems.id})`,
    })
    .from(stkItems)
    .where(and(eq(stkItems.orgId, orgId), inArray(stkItems.id, itemIds)));
  const itemIdSet = new Set(items.map((i) => i.id));
  const itemMap = new Map(items.map((i) => [i.id, i]));
  const warehouseIds = [
    ...new Set(
      lines.flatMap((l) => [l.fromWarehouseId, l.toWarehouseId]).filter((x): x is string => !!x),
    ),
  ];
  const warehouses = warehouseIds.length
    ? await tx
        .select({ id: stkWarehouses.id, archivedAt: stkWarehouses.archivedAt })
        .from(stkWarehouses)
        .where(and(eq(stkWarehouses.orgId, orgId), inArray(stkWarehouses.id, warehouseIds)))
    : [];
  const warehouseIdSet = new Set(warehouses.map((w) => w.id));
  // A direct API call could otherwise submit against an archived warehouse
  // id even though the UI hides archived rows from every picker — silently
  // reintroducing stock into something the archive guard required to be
  // empty (PR-C, spec 2026-08-23-hub-stock-crm-ux-consolidation).
  const archivedWarehouse = warehouses.find((w) => w.archivedAt != null);
  if (archivedWarehouse)
    throw new StockError(`warehouse ${archivedWarehouse.id} is archived`, 'warehouse_archived');

  const lineLikes = lines.map((l) => ({
    id: l.id,
    itemId: l.itemId,
    qty: Number(l.qty),
    rate: l.rate == null ? null : Number(l.rate),
    fromWarehouseId: l.fromWarehouseId,
    toWarehouseId: l.toWarehouseId,
  }));
  for (const l of lineLikes) {
    if (!itemIdSet.has(l.itemId))
      throw new StockError(`item ${l.itemId} not found`, 'item_not_found');
    const errs = validateEntryLine(type, l);
    if (errs.length) throw new StockError(errs.join('; '), 'invalid_line');
    for (const wid of [l.fromWarehouseId, l.toWarehouseId]) {
      if (wid && !warehouseIdSet.has(wid))
        throw new StockError(`warehouse ${wid} not found`, 'warehouse_not_found');
    }
  }
  if (type === 'exchange') {
    if (items.some((item) => item.costManaged))
      throw new StockError(
        'exchange with a restated item is not supported',
        'cost_projection_conflict',
      );
    const code = validateExchange(lineLikes, entry.partyId);
    if (code) throw new StockError(code.replaceAll('_', ' '), code);
  }

  const binKeys = new Set<string>();
  for (const l of lineLikes)
    for (const leg of expandLine(type, l)) binKeys.add(binKey(l.itemId, leg.warehouseId));
  const enabled = stockCheckpointsEnabled(orgId);
  const sourceMetadata = entry.metadata as { source?: unknown; sourceId?: unknown };
  let physicalAt = enabled ? options.physicalAt : undefined;
  if (enabled && type === 'issue' && sourceMetadata.source === 'booking') {
    const bookingId = typeof sourceMetadata.sourceId === 'string' ? sourceMetadata.sourceId : '';
    const booking = await checkpointBookingFacts(tx, orgId, bookingId);
    if (!booking)
      throw new StockError(
        'booking stock movement has no appointment date',
        'booking_date_required',
      );
    // A saved draft may predate the sale link. Match #810 before manually retrying stock.
    const alreadyIssued = issuedAtSaleOf(booking.metadata)
      ? await liveSaleMarkInTx(tx, orgId, bookingId)
      : null;
    if (alreadyIssued)
      throw new StockError(
        'appointment stock was already issued with its sale',
        'booking_stock_issued_at_sale',
        { sale: alreadyIssued.humanId },
      );
    physicalAt = booking.startTime;
  }
  const eligibleKeys = [...binKeys].filter((key) => !options.checkpointExemptBins?.has(key));
  // TODO(handoff): FR-006's general backdated-posting refusal is S3, not S1.
  // See minion-meta proposals/2026-12-06-stock-checkpoint-activation-followups.md.
  const checkpoints = physicalAt
    ? await checkpointsForBins(tx, orgId, eligibleKeys, physicalAt)
    : null;
  if (
    options.expectedCheckpointItems?.some((itemId) =>
      lineLikes.some(
        (line) =>
          line.itemId === itemId &&
          expandLine(type, line).some((leg) => !checkpoints?.has(binKey(itemId, leg.warehouseId))),
      ),
    )
  )
    throw new StockError(
      'the count changed before posting; review the stock draft and retry',
      'checkpoint_changed',
    );
  const movedKeys = new Set([...binKeys].filter((key) => !checkpoints?.has(key)));
  const binMap = await legBins(tx, ctx, guard, movedKeys, options.bins);
  if (options.postedAt) await assertPostedAtAdmissible(tx, orgId, options.postedAt, binKeys);
  const ledgerInserts: Array<typeof stkLedger.$inferInsert> = [];
  const skips: StockCheckpointSkip[] = [];
  const sourceLine = new Map(lines.map((l) => [l.id, l]));
  /** Posts one line's legs into binMap/ledgerInserts; returns Σ valueDelta. */
  const postLine = (l: (typeof lineLikes)[number]): number => {
    let lineValue = 0;
    const legs = expandLine(type, l);
    let carryRate: number | null = null; // transfer: the out-leg's rateUsed feeds the in-leg
    let exactCarry: StockDecimal | undefined;
    for (const leg of legs) {
      const key = binKey(l.itemId, leg.warehouseId);
      const checkpoint = checkpoints?.get(key);
      if (physicalAt && checkpoint) {
        skips.push({
          orgId,
          entryId: id,
          entryLineId: l.id,
          countLineId: checkpoint.countLineId,
          itemId: l.itemId,
          warehouseId: leg.warehouseId,
          qtyDelta: String(leg.qtyDelta),
          phase: 'submit',
          physicalAt,
        });
        continue;
      }
      const bin = binMap.get(key)!;
      if (itemMap.get(l.itemId)?.costManaged) {
        const binExact = lockedExactBins.get(binMap)?.get(key);
        const line = sourceLine.get(l.id)!;
        if (!binExact)
          throw new StockError('exact stock basis missing', 'cost_projection_conflict');
        const qty = stockDecimal(line.qty);
        const qd = leg.qtyDelta < 0 ? qty.neg() : qty;
        if (type === 'transfer' && qd.sign > 0 && !exactCarry)
          throw new StockError('unpaired restated transfer leg', 'cost_projection_conflict');
        const binRate = stockDecimal(binExact.rate);
        const used =
          qd.sign < 0
            ? binRate
            : type === 'transfer'
              ? exactCarry!
              : line.rate === null
                ? binRate
                : stockDecimal(line.rate);
        if (type === 'transfer' && qd.sign < 0) exactCarry = used;
        const vd = qd.times(used);
        ledgerInserts.push(
          ...appendExactLeg(
            binMap,
            key,
            {
              orgId,
              itemId: l.itemId,
              warehouseId: leg.warehouseId,
              entryId: id,
              qtyDelta: '0',
              qtyAfter: '0',
              valuationRate: '0',
              valueDelta: '0',
              ...(options.postedAt ? { postedAt: options.postedAt } : {}),
            },
            qd,
            vd,
          ),
        );
        continue;
      }
      const rate = leg.rate ?? carryRate;
      if (leg.qtyDelta < 0 && !ALLOW_NEGATIVE_STOCK_V1 && wouldGoNegative(bin, leg.qtyDelta)) {
        const item = itemMap.get(l.itemId);
        const itemLabel = item ? `${item.code} (${item.name})` : l.itemId;
        throw new StockError(
          `insufficient stock for ${itemLabel} in warehouse ${leg.warehouseId}: ${bin.qty} available`,
          'negative_stock',
          { itemId: l.itemId, item: item?.name ?? l.itemId, onHand: bin.qty, requested: l.qty },
        );
      }
      const { valueDelta, rateUsed } = computeLegValue(bin, leg.qtyDelta, rate);
      const { residual, ...next } = applyLedgerDelta(bin, leg.qtyDelta, valueDelta);
      binMap.set(key, next);
      lockedExactBins.get(binMap)?.delete(key);
      lineValue += valueDelta;
      if (type === 'transfer' && leg.qtyDelta < 0) carryRate = rateUsed;
      ledgerInserts.push(
        ...withResidual(
          {
            orgId,
            itemId: l.itemId,
            warehouseId: leg.warehouseId,
            entryId: id,
            qtyDelta: String(leg.qtyDelta),
            qtyAfter: String(next.qty),
            valuationRate: String(next.rate),
            valueDelta: String(valueDelta),
            ...(options.postedAt ? { postedAt: options.postedAt } : {}),
          },
          residual,
        ),
      );
    }
    return lineValue;
  };

  if (type === 'exchange') {
    // Canje (spec 142): the outgoing side posts first at the locked bins'
    // averages; that value is carried into the incoming lines by quantity.
    // Both sides' unit costs are written back to the lines (an outgoing line's
    // rate is informational — the ledger already consumed at the bin rate).
    const setRate = (l: (typeof lineLikes)[number], rate: number) =>
      tx
        .update(stkEntryLines)
        .set({ rate: String(rate) })
        .where(and(eq(stkEntryLines.id, l.id), eq(stkEntryLines.orgId, orgId)));
    let outValue = 0;
    for (const l of lineLikes.filter((x) => x.fromWarehouseId)) {
      const rate = binMap.get(binKey(l.itemId, l.fromWarehouseId!))!.rate;
      outValue -= postLine(l);
      await setRate(l, rate);
    }
    const ins = lineLikes.filter((l) => l.toWarehouseId);
    const rates = splitExchangeValue(outValue, ins);
    for (const [i, l] of ins.entries()) {
      l.rate = rates[i];
      postLine(l);
      await setRate(l, rates[i]);
    }
  } else for (const l of lineLikes) postLine(l);

  if (ledgerInserts.length) await tx.insert(stkLedger).values(ledgerInserts);
  await writeBins(tx, orgId, binMap, movedKeys);
  await recordSkips(tx, skips);

  const humanId = entry.humanId ?? (await nextSerialId(tx, orgId, 'STE-.YYYY.-', new Date()));
  const [updated] = await tx
    .update(stkEntries)
    .set({
      status: 'submitted',
      humanId,
      postedAt: options.postedAt ?? new Date(),
      ...(physicalAt ? { physicalAt } : {}),
      updatedAt: new Date(),
    })
    .where(eq(stkEntries.id, id))
    .returning();
  if (type === 'issue' && sourceMetadata?.source === 'booking')
    await clearSaleShortageInTx(tx, ctx, String(sourceMetadata.sourceId), id);
  // Transactional — pg_notify only delivers on commit, so this rides the same
  // atomicity as the ledger/bin writes above (unlike recordAudit below, which
  // runs in its own tx per the codebase's existing convention).
  await emitHubEvent(tx, { type: 'stock.entry_submitted', orgId, entryId: id, entryType: type });
  return { entry: updated, transitioned: true };
}

/** Cancel a submitted entry: inserts REVERSING ledger rows (never deletes),
 *  same locking discipline as submit. Exact by construction — see
 *  applyLedgerDelta's doc comment on invertibility. */
export async function cancelEntry(ctx: CoreCtx, id: string, actor: Actor): Promise<StkEntry> {
  const result = await withOrgCore(ctx, async (tx) => {
    return cancelEntryInTx(tx, ctx, await lockStockWrite(tx, ctx), id, actor, {
      checkRecordLock: true,
    });
  });
  await recordAudit(ctx, {
    refType: 'stk_entry',
    refId: id,
    op: 'workflow',
    changes: [{ field: 'status', label: 'Cancel', old: 'submitted', new: 'cancelled' }],
    actor,
  });
  return result;
}

/** Same-transaction cancel. `postedAt` dates only the reversal ledger rows; the entry keeps its own posting time. */
export async function cancelEntryInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  id: string,
  actor: Actor,
  options: StockPostingOptions = {},
): Promise<StkEntry> {
  assertStockWriteGuard(tx, ctx, guard);
  const orgId = ctx.tenantId;
  const [entry] = await tx
    .select()
    .from(stkEntries)
    .where(and(eq(stkEntries.id, id), eq(stkEntries.orgId, orgId)))
    .for('update');
  if (!entry) throw new StockError('entry not found', 'not_found');
  if (entry.status !== 'submitted')
    throw new StockError(`entry is ${entry.status}, not submitted`, 'not_submitted');
  const enabled = stockCheckpointsEnabled(orgId);
  // Once adopted, an adjustment remains a locked count's source even on rollback of the opt-in.
  if (entry.type === 'adjustment' && (enabled || entry.physicalAt)) {
    const [count] = await tx
      .select({ humanId: stkCounts.humanId })
      .from(stkCounts)
      .where(
        and(
          eq(stkCounts.orgId, orgId),
          eq(stkCounts.adjustmentEntryId, id),
          eq(stkCounts.status, 'locked'),
        ),
      );
    if (count)
      throw new StockError(
        `movement is the adjustment for count ${count.humanId}`,
        'count_adjustment',
        {
          count: count.humanId,
        },
      );
  }
  if (options.checkRecordLock && entry.type === 'receipt' && entry.postedAt) {
    // An org without finance settings could always cancel; corrections refuse it (spec 124). With the default
    // policy cancel keeps today's behaviour (spec 140 FR-006); once the org saved its own rules it fails closed.
    const lock = await recordLockFor(tx, orgId, {
      type: 'stock_receipt',
      id,
      postedAt: entry.postedAt,
    }).catch(async (e: unknown) => {
      if (
        e instanceof CorrectionError &&
        e.code === 'policy_unverified' &&
        !(await hasLockPolicyRow(tx, orgId))
      )
        return null;
      throw e;
    });
    if (lock?.locked) throw lockRefusalError(lock);
    // An active owner unlock for this receipt lets the cancel through and is used up in the same commit.
    if (lock?.unlock)
      await consumeUnlockInTx(
        tx,
        orgId,
        {
          eventId: lock.unlock.eventId,
          recordId: id,
          rules: lock.rules,
          detail: { cancelled: true },
        },
        personActor(ctx, actor.name ?? null),
      );
  }

  // Posting order: a residual row is reversed after the movement it corrected.
  const origRows = await listOperationalReversalLegs(tx, orgId, id);
  if (!origRows.length) {
    const [priorSkip] = entry.physicalAt
      ? await tx
          .select({ id: stkCheckpointSkips.id })
          .from(stkCheckpointSkips)
          .where(
            and(
              eq(stkCheckpointSkips.orgId, orgId),
              eq(stkCheckpointSkips.entryId, id),
              eq(stkCheckpointSkips.phase, 'submit'),
            ),
          )
          .limit(1)
      : [];
    if (!priorSkip) throw new StockError('no ledger rows to reverse', 'no_ledger');
  }

  const binKeys = new Set(origRows.map((r) => binKey(r.itemId, r.warehouseId)));
  // TODO(handoff): verify older entries whose posting time is not a reliable physical-time proxy
  // before activation. See minion-meta proposals/2026-12-06-stock-checkpoint-activation-followups.md.
  const originalTime = entry.physicalAt ?? entry.postedAt;
  const checkpoints =
    enabled && originalTime
      ? await checkpointsForBins(
          tx,
          orgId,
          [...binKeys].filter((key) => !options.checkpointExemptBins?.has(key)),
          originalTime,
        )
      : null;
  const movedKeys = new Set([...binKeys].filter((key) => !checkpoints?.has(key)));
  const binMap = await legBins(tx, ctx, guard, movedKeys, options.bins);
  if (options.postedAt) await assertPostedAtAdmissible(tx, orgId, options.postedAt, binKeys);

  const ledgerInserts: Array<typeof stkLedger.$inferInsert> = [];
  const skips: StockCheckpointSkip[] = [];
  for (const r of origRows) {
    const key = binKey(r.itemId, r.warehouseId);
    const qd = r.costManaged ? stockDecimal(r.qtyDelta).neg() : null;
    const legacyQty = qd ? null : -Number(r.qtyDelta);
    const checkpoint = checkpoints?.get(key);
    if (originalTime && checkpoint) {
      // The residual paired with an absorbed movement must not post on its own.
      if (qd ? qd.sign !== 0 : legacyQty !== 0)
        skips.push({
          orgId,
          entryId: id,
          countLineId: checkpoint.countLineId,
          itemId: r.itemId,
          warehouseId: r.warehouseId,
          qtyDelta: qd?.toString() ?? String(legacyQty),
          phase: 'cancel',
          physicalAt: originalTime,
        });
      continue;
    }
    if (qd) {
      ledgerInserts.push(
        ...appendExactLeg(
          binMap,
          key,
          {
            orgId,
            itemId: r.itemId,
            warehouseId: r.warehouseId,
            entryId: id,
            qtyDelta: '0',
            qtyAfter: '0',
            valuationRate: '0',
            valueDelta: '0',
            ...(options.postedAt ? { postedAt: options.postedAt } : {}),
          },
          qd,
          stockDecimal(r.valueDelta).neg(),
        ),
      );
      continue;
    }
    const bin = binMap.get(key)!;
    const qtyDelta = legacyQty!;
    const valueDelta = -Number(r.valueDelta);
    if (qtyDelta < 0 && !ALLOW_NEGATIVE_STOCK_V1 && wouldGoNegative(bin, qtyDelta)) {
      throw new StockError(
        `cancelling would take item ${r.itemId} in warehouse ${r.warehouseId} negative`,
        'negative_stock',
      );
    }
    const { residual, ...next } = applyLedgerDelta(bin, qtyDelta, valueDelta);
    binMap.set(key, next);
    lockedExactBins.get(binMap)?.delete(key);
    ledgerInserts.push(
      ...withResidual(
        {
          orgId,
          itemId: r.itemId,
          warehouseId: r.warehouseId,
          entryId: id,
          qtyDelta: String(qtyDelta),
          qtyAfter: String(next.qty),
          valuationRate: String(next.rate),
          valueDelta: String(valueDelta),
          ...(options.postedAt ? { postedAt: options.postedAt } : {}),
        },
        residual,
      ),
    );
  }

  if (ledgerInserts.length) await tx.insert(stkLedger).values(ledgerInserts);
  await writeBins(tx, orgId, binMap, movedKeys);
  await recordSkips(tx, skips);

  const [updated] = await tx
    .update(stkEntries)
    .set({
      status: 'cancelled',
      ...(skips.length ? { physicalAt: originalTime } : {}),
      updatedAt: new Date(),
    })
    .where(eq(stkEntries.id, id))
    .returning();
  const source = entry.metadata as { source?: unknown; sourceId?: unknown } | null;
  if (
    entry.type === 'issue' &&
    source?.source === 'booking' &&
    typeof source.sourceId === 'string'
  ) {
    // Keep historical quantities and the reversed entry reference. Only the
    // exact booking's currently realized rows stop reporting consumption.
    const now = new Date();
    await tx
      .update(stkAccruals)
      .set({ status: 'released', releasedAt: now, updatedAt: now })
      .where(
        and(
          eq(stkAccruals.orgId, orgId),
          eq(stkAccruals.source, 'booking'),
          eq(sql`${stkAccruals.sourceId}::text`, source.sourceId),
          eq(stkAccruals.status, 'realized'),
          eq(stkAccruals.realizedEntryId, id),
        ),
      );
    if (UUID_RE.test(source.sourceId)) await markIssueCancelledInTx(tx, orgId, source.sourceId, id);
    await restoreSaleShortageInTx(tx, ctx, source.sourceId, id);
  }
  return updated;
}

// ── Queries: bins + ledger ───────────────────────────────────────────────────

/** Stock figures as posted. Only a form that prices new movements asks for the `operational` rate. */
export function getBins(
  ctx: CoreCtx,
  filters: { itemId?: string; warehouseId?: string; basis?: 'operational' } = {},
): Promise<StkBin[]> {
  return withOrgCore(ctx, (tx) => {
    const bins = filters.basis ? stkBins : stockReportBins;
    const conds = [eq(bins.orgId, ctx.tenantId)];
    if (filters.itemId) conds.push(eq(bins.itemId, filters.itemId));
    if (filters.warehouseId) conds.push(eq(bins.warehouseId, filters.warehouseId));
    return tx
      .select()
      .from(bins)
      .where(and(...conds));
  });
}

/** An item + warehouse whose movements don't add up to its stock value (spec 144). */
export interface LedgerValueGap {
  itemId: string;
  itemName: string;
  warehouseId: string;
  /** Stock value (qty × average) minus Σ movement value. */
  gap: number;
  /** The first movement after which the running sum stopped matching the bin snapshot. */
  since: { entryId: string; type: string; humanId: string | null; postedAt: string } | null;
}

/** Items whose Σ ledger value_delta ≠ qty × valuation_rate by more than a cent, largest first.
 *  TODO(handoff): spec 144 TO-BE §2 also wants this in the spec 122 stock reconciliation report,
 *  which is not on master yet — call ledgerValueGaps there when it lands
 *  (meta proposals/2026-11-17-hub-faces-stock-reconciliation-handoff.md item 7). */
export function ledgerValueGaps(ctx: CoreCtx): Promise<LedgerValueGap[]> {
  return withOrgCore(ctx, async (tx) => {
    const org = ctx.tenantId;
    const rows = (await tx.execute(sql`
      with sums as (
        select item_id, warehouse_id, sum(value_delta) v from stk_cost_ledger_v1
         where org_id = ${org} group by 1, 2
      ), gaps as (
        select coalesce(s.item_id, b.item_id) item_id, coalesce(s.warehouse_id, b.warehouse_id) warehouse_id,
               coalesce(b.qty * b.valuation_rate, 0) - coalesce(s.v, 0) gap
          from sums s
          full join (select * from stk_bins where org_id = ${org}) b
            on b.item_id = s.item_id and b.warehouse_id = s.warehouse_id
      ), bad as (
        select * from gaps where abs(gap) > 0.01
      ), drift as (
        select l.id, l.item_id, l.warehouse_id, l.entry_id, l.posted_at,
               sum(l.value_delta) over (partition by l.item_id, l.warehouse_id order by l.id)
                 - l.qty_after * l.valuation_rate d,
               lead(l.entry_id) over (partition by l.item_id, l.warehouse_id order by l.id) next_entry
          from stk_cost_ledger_v1 l join bad o on o.item_id = l.item_id and o.warehouse_id = l.warehouse_id
         where l.org_id = ${org}
      ), first_off as (
        -- Judge an entry on its LAST row for the bin: between a movement and its own
        -- residual row the running sum is off by exactly that residual, and is healthy.
        select distinct on (item_id, warehouse_id) item_id, warehouse_id, entry_id, posted_at
          from drift where abs(d) > 0.01 and next_entry is distinct from entry_id
         order by item_id, warehouse_id, id
      )
      select o.item_id::text item_id, i.name item_name, o.warehouse_id::text warehouse_id,
             o.gap::float8 gap, f.entry_id::text entry_id, f.posted_at, e.type, e.human_id
        from bad o
        join stk_items i on i.id = o.item_id and i.org_id = ${org}
        left join first_off f on f.item_id = o.item_id and f.warehouse_id = o.warehouse_id
        left join stk_entries e on e.id = f.entry_id and e.org_id = ${org}
       order by abs(o.gap) desc`)) as unknown as Array<{
      item_id: string;
      item_name: string;
      warehouse_id: string;
      gap: number;
      entry_id: string | null;
      posted_at: Date | string | null;
      type: string | null;
      human_id: string | null;
    }>;
    return rows.map((r) => ({
      itemId: r.item_id,
      itemName: r.item_name,
      warehouseId: r.warehouse_id,
      gap: Number(r.gap),
      since:
        r.entry_id && r.posted_at
          ? {
              entryId: r.entry_id,
              type: r.type ?? '',
              humanId: r.human_id,
              postedAt: new Date(r.posted_at).toISOString(),
            }
          : null,
    }));
  });
}

export function getLedger(
  ctx: CoreCtx,
  itemId: string,
  warehouseId?: string,
): Promise<StkLedgerRow[]> {
  return withOrgCore(ctx, (tx) => {
    const conds = [eq(stkLedger.orgId, ctx.tenantId), eq(stkLedger.itemId, itemId)];
    if (warehouseId) conds.push(eq(stkLedger.warehouseId, warehouseId));
    return tx
      .select()
      .from(stkLedger)
      .where(and(...conds))
      .orderBy(desc(stkLedger.postedAt), desc(stkLedger.id));
  });
}

/** Batch-resolve entry human ids for the item detail Ledger's `entry` column
 *  (label `ENT-{humanId}`, spec Bundle C #2) — one query for every distinct
 *  `entryId` the ledger rows carry, never N+1. */
export function listEntryRefs(
  ctx: CoreCtx,
  ids: string[],
): Promise<{ id: string; humanId: string | null }[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return withOrgCore(ctx, (tx) =>
    tx
      .select({ id: stkEntries.id, humanId: stkEntries.humanId })
      .from(stkEntries)
      .where(and(eq(stkEntries.orgId, ctx.tenantId), inArray(stkEntries.id, ids))),
  );
}

/** Most recent org-wide movements, across all items — the /stock overview's
 *  "recent movements" card. Not item-scoped (unlike getLedger), so it's a
 *  separate small query rather than an optional param on getLedger. */
export function getRecentLedger(ctx: CoreCtx, limit = 20): Promise<StkLedgerRow[]> {
  return withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(stkLedger)
      .where(eq(stkLedger.orgId, ctx.tenantId))
      .orderBy(desc(stkLedger.postedAt), desc(stkLedger.id))
      .limit(limit),
  );
}

// ── rebuildBins — recovery path ──────────────────────────────────────────────

export interface RebuildResult {
  itemsAffected: number;
  binsWritten: number;
}

/** Replays the ledger into bins (bins are a cache; the ledger is truth).
 *  Scoped to one item when `itemId` is given, else the whole org. */
export async function rebuildBins(ctx: CoreCtx, itemId?: string): Promise<RebuildResult> {
  const orgId = ctx.tenantId;
  return withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const conds = [eq(stkLedger.orgId, orgId)];
    if (itemId) conds.push(eq(stkLedger.itemId, itemId));
    const rows = await tx
      .select({
        ...getTableColumns(stkLedger),
        corrected: sql<boolean>`exists (select from stk_cost_active_items c where c.org_id=${orgId})`,
      })
      .from(stkLedger)
      .where(and(...conds));
    if (rows[0]?.corrected) return rebuildOperationalBinsInTx(tx, orgId, itemId);

    const replay: LedgerReplayRow[] = rows.map((r) => ({
      itemId: r.itemId,
      warehouseId: r.warehouseId,
      seq: r.id,
      qtyAfter: Number(r.qtyAfter),
      valuationRate: Number(r.valuationRate),
    }));
    const bins = replayBins(replay);

    const binConds = [eq(stkBins.orgId, orgId)];
    if (itemId) binConds.push(eq(stkBins.itemId, itemId));
    await tx.delete(stkBins).where(and(...binConds));
    for (const bin of bins.values()) {
      await tx.insert(stkBins).values({
        orgId,
        itemId: bin.itemId,
        warehouseId: bin.warehouseId,
        qty: String(bin.qty),
        valuationRate: String(bin.rate),
      });
    }
    return {
      itemsAffected: new Set([...bins.values()].map((b) => b.itemId)).size,
      binsWritten: bins.size,
    };
  });
}

// ── Reorder alerts — plugs into the generic notifications tick ──────────────
// Registers a candidate source (mirrors bg-runtime's registerJobHandler): an
// org admin can create a notif_rules row with trigger_table='stk_reorder'
// through the EXISTING /api/notifications/rules CRUD — no new UI needed. The
// dedupe triggerKey notif.service.ts uses for sourced rules is a permanent
// 'threshold' key (matches the plan's resolution: reuse notif_log's existing
// once-per-(rule,entity,key) dedupe rather than adding a state column) —
// ponytail ceiling: a bin alerts once and stays claimed even if it recovers
// above reorder_level and dips again; re-arming needs a recovery marker or a
// ledger scan, add if someone hits it.
registerNotifCandidateSource('stk_reorder', async (tx, orgId) =>
  (await lowStockInTx(tx, orgId)).map((r) => ({
    id: `${r.itemId}:${r.warehouseId}`,
    item_code: r.itemCode,
    item_name: r.itemName,
    warehouse_name: r.warehouseName,
    qty: r.qty,
    reorder_level: r.reorderLevel,
  })),
);

// ── Consumption map (P5.1) — fin_product → stk_items consumed per unit ─────

export interface ConsumptionRow {
  id: string;
  finProductId: string;
  productName: string;
  productCode: string;
  itemId: string;
  itemName: string;
  itemCode: string;
  uom: string;
  consumptionUom: string | null;
  unitsPerStockUom: number | null;
  subunitsPerStockUom: number | null;
  diagramEnabled: boolean;
  qtyPerUnit: number;
  note: string | null;
}

export function listConsumption(
  ctx: CoreCtx,
  filters: { finProductId?: string; itemId?: string } = {},
): Promise<ConsumptionRow[]> {
  return withOrgCore(ctx, (tx) => listConsumptionInTx(tx, ctx, filters));
}

export async function listConsumptionInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  filters: { finProductId?: string; itemId?: string },
): Promise<ConsumptionRow[]> {
  const conds = [eq(stkConsumption.orgId, ctx.tenantId)];
  if (filters.finProductId) conds.push(eq(stkConsumption.finProductId, filters.finProductId));
  if (filters.itemId) conds.push(eq(stkConsumption.itemId, filters.itemId));
  const rows = await tx
    .select({
      id: stkConsumption.id,
      finProductId: stkConsumption.finProductId,
      productName: finProducts.name,
      productCode: finProducts.code,
      itemId: stkConsumption.itemId,
      itemName: stkItems.name,
      itemCode: stkItems.code,
      uom: stkItems.uom,
      consumptionUom: stkItems.consumptionUom,
      unitsPerStockUom: stkItems.unitsPerStockUom,
      subunitsPerStockUom: stkItems.subunitsPerStockUom,
      diagramEnabled: stkItems.diagramEnabled,
      qtyPerUnit: stkConsumption.qtyPerUnit,
      note: stkConsumption.note,
    })
    .from(stkConsumption)
    .innerJoin(finProducts, eq(finProducts.id, stkConsumption.finProductId))
    .innerJoin(stkItems, eq(stkItems.id, stkConsumption.itemId))
    .where(and(...conds))
    .orderBy(asc(finProducts.name), asc(stkItems.name));
  return rows.map((r) => ({
    ...r,
    qtyPerUnit: Number(r.qtyPerUnit),
    unitsPerStockUom: r.unitsPerStockUom == null ? null : Number(r.unitsPerStockUom),
    subunitsPerStockUom: r.subunitsPerStockUom == null ? null : Number(r.subunitsPerStockUom),
  }));
}

/** Read a single mapping row by id (PATCH route needs the (finProductId, itemId)
 *  natural key before it can call setConsumption's upsert). */
export async function getConsumptionById(ctx: CoreCtx, id: string): Promise<StkConsumption | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select()
      .from(stkConsumption)
      .where(and(eq(stkConsumption.id, id), eq(stkConsumption.orgId, ctx.tenantId)));
    return row ?? null;
  });
}

export interface SetConsumptionInput {
  finProductId: string;
  itemId: string;
  qtyPerUnit: number;
  note?: string | null;
}

/** Upsert on the (org, fin_product, item) unique key. Validates the item is a
 *  real stock item (not a service-only / non-stock row) and the fin_product
 *  belongs to this org — both are soft refs (no DB FK to fin_products), so
 *  this is the only place that catches a typo'd id. Logs the old→new
 *  qty_per_unit to doc_audit_log in the same transaction: a failed audit entry
 *  refuses the save. A no-op change (e.g. only `note` patched) emits nothing, per recordAuditInTx's own empty-changes guard. */
export async function setConsumption(
  ctx: CoreCtx,
  input: SetConsumptionInput,
  actor: Actor,
): Promise<StkConsumption> {
  return withOrgCore(ctx, async (tx) =>
    setConsumptionInTx(tx, ctx, await lockStockWrite(tx, ctx), input, actor),
  );
}

/** `setConsumption` inside the caller's transaction, so a catalog save keeps its whole recipe or none. */
export async function setConsumptionInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  input: SetConsumptionInput,
  actor: Actor,
): Promise<StkConsumption> {
  assertStockWriteGuard(tx, ctx, guard);
  if (!(Number.isFinite(input.qtyPerUnit) && input.qtyPerUnit >= 0))
    throw new StockError('qtyPerUnit must be >= 0', 'invalid_qty');
  const [item] = await tx
    .select({ id: stkItems.id, isStockItem: stkItems.isStockItem })
    .from(stkItems)
    .where(and(eq(stkItems.id, input.itemId), eq(stkItems.orgId, ctx.tenantId)));
  if (!item) throw new StockError('item not found', 'item_not_found');
  if (!item.isStockItem) throw new StockError('item is not a stock item', 'not_stock_item');

  const [product] = await tx
    .select({ id: finProducts.id })
    .from(finProducts)
    .where(and(eq(finProducts.id, input.finProductId), eq(finProducts.orgId, ctx.tenantId)));
  if (!product) throw new StockError('fin product not found', 'product_not_found');

  const [existing] = await tx
    .select({ qtyPerUnit: stkConsumption.qtyPerUnit })
    .from(stkConsumption)
    .where(
      and(
        eq(stkConsumption.orgId, ctx.tenantId),
        eq(stkConsumption.finProductId, input.finProductId),
        eq(stkConsumption.itemId, input.itemId),
      ),
    );

  const [row] = await tx
    .insert(stkConsumption)
    .values({
      orgId: ctx.tenantId,
      finProductId: input.finProductId,
      itemId: input.itemId,
      qtyPerUnit: String(input.qtyPerUnit),
      note: input.note ?? null,
    })
    .onConflictDoUpdate({
      target: [stkConsumption.orgId, stkConsumption.finProductId, stkConsumption.itemId],
      set: {
        qtyPerUnit: String(input.qtyPerUnit),
        note: input.note ?? null,
        updatedAt: new Date(),
      },
    })
    .returning();

  const oldQtyPerUnit = existing ? Number(existing.qtyPerUnit) : null;

  await recordAuditInTx(tx, ctx, {
    refType: 'stk_consumption',
    refId: row.id,
    op: oldQtyPerUnit == null ? 'create' : 'update',
    changes:
      oldQtyPerUnit === input.qtyPerUnit
        ? []
        : [
            {
              field: 'qtyPerUnit',
              label: 'Qty per unit',
              old: oldQtyPerUnit,
              new: input.qtyPerUnit,
            },
          ],
    actor,
  });
  return row;
}

export async function deleteConsumption(ctx: CoreCtx, id: string): Promise<boolean> {
  return withOrgCore(ctx, async (tx) =>
    deleteConsumptionInTx(tx, ctx, await lockStockWrite(tx, ctx), id),
  );
}

export async function deleteConsumptionInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  id: string,
): Promise<boolean> {
  assertStockWriteGuard(tx, ctx, guard);
  const res = await tx
    .delete(stkConsumption)
    .where(and(eq(stkConsumption.id, id), eq(stkConsumption.orgId, ctx.tenantId)))
    .returning({ id: stkConsumption.id });
  return res.length > 0;
}

// ── Invoice ↔ stock interconnect (P5.1) ──────────────────────────────────────
// NEVER writes fin_* rows — the invoice→stock link lives entirely in
// stk_entries.metadata ({source:'invoice', invoiceId, providerRef}); SUSII sync
// delete-replaces fin_invoice_items on every run (finance.service.ts), so
// anything written back there would be silently wiped on the next sync.

export interface InvoicePreviewLine {
  itemId: string;
  itemName: string;
  itemCode: string;
  uom: string;
  /** Stock uom, converted from qtyConsumption and rounded to 4dp — what
   *  actually posts to the ledger. Kept for existing UI callers. */
  qty: number;
  /** Stock uom (existing field, unchanged shape). */
  available: number;
  /** Raw aggregated qty in the item's CONSUMPTION uom (== stock uom when the
   *  item has none set — `qty` above is then identical). */
  qtyConsumption: number;
  consumptionUom: string | null;
  unitsPerStockUom: number | null;
  subunitsPerStockUom: number | null;
  diagramEnabled: boolean;
  /** Moving-avg cost of one stock uom at this warehouse, at preview time. */
  estUnitCost: number;
  /** qty × estUnitCost — the line's potential spend. */
  estValue: number;
}

export interface InvoicePreviewUnmatched {
  description: string;
  quantity: number;
}

export interface InvoicePreview {
  lines: InvoicePreviewLine[];
  unmatched: InvoicePreviewUnmatched[];
}

/**
 * Aggregates one invoice's line items into stock-issue lines through the
 * product's stk_consumption recipe (qty = invoice qty × qty_per_unit) — the
 * one stock path a sellable has (meta spec 024). Invoice items without a
 * recipe are reported in `unmatched` (name-only — nothing to act on).
 */
export async function buildInvoiceIssuePreview(
  ctx: CoreCtx,
  invoiceId: string,
  warehouseId: string,
): Promise<InvoicePreview> {
  return withOrgCore(ctx, async (tx) => {
    const [invoice] = await tx
      .select({ id: finInvoices.id })
      .from(finInvoices)
      .where(and(eq(finInvoices.id, invoiceId), eq(finInvoices.orgId, ctx.tenantId)));
    if (!invoice) throw new StockError('invoice not found', 'invoice_not_found');

    const invoiceItems = await tx
      .select({
        productId: finInvoiceItems.productId,
        description: finInvoiceItems.description,
        quantity: finInvoiceItems.quantity,
      })
      .from(finInvoiceItems)
      .where(eq(finInvoiceItems.invoiceId, invoiceId));

    const productIds = [
      ...new Set(invoiceItems.map((i) => i.productId).filter((id): id is string => !!id)),
    ];

    const mappingRows = await tx
      .select({
        finProductId: stkConsumption.finProductId,
        itemId: stkConsumption.itemId,
        qtyPerUnit: stkConsumption.qtyPerUnit,
      })
      .from(stkConsumption)
      .where(
        and(
          eq(stkConsumption.orgId, ctx.tenantId),
          inArray(stkConsumption.finProductId, productIds),
        ),
      );
    const mappingsByProduct = new Map<string, { itemId: string; qtyPerUnit: number }[]>();
    for (const m of mappingRows) {
      const list = mappingsByProduct.get(m.finProductId) ?? [];
      list.push({ itemId: m.itemId, qtyPerUnit: Number(m.qtyPerUnit) });
      mappingsByProduct.set(m.finProductId, list);
    }

    const qtyByItem = new Map<string, number>();
    const unmatched: InvoicePreviewUnmatched[] = [];
    for (const line of invoiceItems) {
      const quantity = Number(line.quantity ?? 0);
      if (!line.productId) {
        unmatched.push({ description: line.description ?? '(no description)', quantity });
        continue;
      }
      const mappings = mappingsByProduct.get(line.productId);
      if (mappings?.length) {
        for (const m of mappings)
          qtyByItem.set(m.itemId, (qtyByItem.get(m.itemId) ?? 0) + quantity * m.qtyPerUnit);
        continue;
      }
      unmatched.push({ description: line.description ?? '(no description)', quantity });
    }

    const lines = await previewLinesForItemQtys(tx, ctx.tenantId, qtyByItem, warehouseId);
    return { lines, unmatched };
  });
}

/**
 * Expand mapped recipe parents to the stock leaves that the accrual/issue
 * commit paths actually move. A direct stock-leaf mapping remains an identity.
 */
async function expandPreviewQtyToStockLeaves(
  tx: CoreTx,
  orgId: string,
  qtyByItem: Map<string, number>,
): Promise<Map<string, number>> {
  if (!qtyByItem.size) return qtyByItem;
  const edgeRows = await tx
    .select({
      parentItemId: stkItemComponents.parentItemId,
      childItemId: stkItemComponents.childItemId,
      qty: stkItemComponents.qty,
    })
    .from(stkItemComponents)
    .where(eq(stkItemComponents.orgId, orgId));
  if (!edgeRows.length) return qtyByItem;

  const byParent = edgesByParent(
    edgeRows.map((edge) => ({
      parentItemId: edge.parentItemId,
      childItemId: edge.childItemId,
      qty: Number(edge.qty),
    })),
  );
  const involved = new Set<string>([
    ...qtyByItem.keys(),
    ...edgeRows.flatMap((edge) => [edge.parentItemId, edge.childItemId]),
  ]);
  const flagRows = await tx
    .select({ id: stkItems.id, isStockItem: stkItems.isStockItem })
    .from(stkItems)
    .where(and(eq(stkItems.orgId, orgId), inArray(stkItems.id, [...involved])));
  const stockFlag = new Map(flagRows.map((row) => [row.id, row.isStockItem]));
  const expanded = new Map<string, number>();
  for (const [itemId, qtyConsumption] of qtyByItem) {
    explodeToStockLeaves(
      itemId,
      qtyConsumption,
      byParent,
      (id) => stockFlag.get(id) ?? true,
      expanded,
    );
  }
  return expanded;
}

/**
 * Shared preview tail for both invoice and service paths: expands any recipe
 * parents, then joins stock-leaf metadata + warehouse bins and builds the
 * gauge-ready lines (stock-uom `qty` converted authoritatively, plus the raw
 * consumption qty and UOM fields the ConsumptionGauge needs).
 */
async function previewLinesForItemQtys(
  tx: CoreTx,
  orgId: string,
  qtyByItem: Map<string, number>,
  warehouseId: string,
): Promise<InvoicePreviewLine[]> {
  const previewQtyByItem = await expandPreviewQtyToStockLeaves(tx, orgId, qtyByItem);
  // a 0-qty mapping is stored ("used, amount asked at completion") but never previewed as a line
  const itemIds = [...previewQtyByItem].filter(([, q]) => q > 0).map(([id]) => id);
  if (!itemIds.length) return [];
  const itemRows = await tx
    .select({
      id: stkItems.id,
      name: stkItems.name,
      code: stkItems.code,
      uom: stkItems.uom,
      consumptionUom: stkItems.consumptionUom,
      unitsPerStockUom: stkItems.unitsPerStockUom,
      subunitsPerStockUom: stkItems.subunitsPerStockUom,
      diagramEnabled: stkItems.diagramEnabled,
    })
    .from(stkItems)
    .where(inArray(stkItems.id, itemIds));
  const itemById = new Map(itemRows.map((r) => [r.id, r]));

  const binRows = await tx
    .select({ itemId: stkBins.itemId, qty: stkBins.qty, valuationRate: stkBins.valuationRate })
    .from(stkBins)
    .where(
      and(
        eq(stkBins.orgId, orgId),
        eq(stkBins.warehouseId, warehouseId),
        inArray(stkBins.itemId, itemIds),
      ),
    );
  const availableByItem = new Map(binRows.map((r) => [r.itemId, Number(r.qty)]));
  const rateByItem = new Map(binRows.map((r) => [r.itemId, Number(r.valuationRate)]));

  return itemIds.map((itemId) => {
    const item = itemById.get(itemId);
    const qtyConsumption = previewQtyByItem.get(itemId)!;
    const unitsPerStockUom = item?.unitsPerStockUom == null ? null : Number(item.unitsPerStockUom);
    const qty = round4(consumptionToStockQty({ unitsPerStockUom }, qtyConsumption));
    return {
      itemId,
      itemName: item?.name ?? itemId,
      itemCode: item?.code ?? '',
      uom: item?.uom ?? 'unit',
      qty,
      available: availableByItem.get(itemId) ?? 0,
      qtyConsumption,
      consumptionUom: item?.consumptionUom ?? null,
      unitsPerStockUom,
      subunitsPerStockUom:
        item?.subunitsPerStockUom == null ? null : Number(item.subunitsPerStockUom),
      diagramEnabled: item?.diagramEnabled ?? false,
      estUnitCost: rateByItem.get(itemId) ?? 0,
      estValue: round4((rateByItem.get(itemId) ?? 0) * qty),
    };
  });
}

/**
 * Converts client-supplied lines to ledger (stock-uom) qty. Lines carrying a
 * `qtyConsumption` are converted authoritatively server-side (the client's own
 * `qty` is ignored) — the server owns the conversion factor, not the caller's
 * arithmetic. Shared by the invoice and service issue paths.
 */
async function resolveConsumptionLines(
  tx: CoreTx,
  orgId: string,
  lines: CreateIssueFromInvoiceLine[],
): Promise<{ itemId: string; qty: number }[]> {
  const convertItemIds = [
    ...new Set(lines.filter((l) => l.qtyConsumption != null).map((l) => l.itemId)),
  ];
  const unitsPerStockUomByItem = new Map<string, number | null>();
  if (convertItemIds.length) {
    const rows = await tx
      .select({ id: stkItems.id, unitsPerStockUom: stkItems.unitsPerStockUom })
      .from(stkItems)
      .where(and(eq(stkItems.orgId, orgId), inArray(stkItems.id, convertItemIds)));
    for (const r of rows)
      unitsPerStockUomByItem.set(
        r.id,
        r.unitsPerStockUom == null ? null : Number(r.unitsPerStockUom),
      );
  }
  return lines.map((l) => {
    if (l.qtyConsumption == null) return { itemId: l.itemId, qty: l.qty };
    const unitsPerStockUom = unitsPerStockUomByItem.get(l.itemId) ?? null;
    return {
      itemId: l.itemId,
      qty: round4(consumptionToStockQty({ unitsPerStockUom }, l.qtyConsumption)),
    };
  });
}

export interface ServicePreview {
  productName: string;
  productCode: string | null;
  lines: InvoicePreviewLine[];
  /** Service products consume only via stk_consumption — a product with no
   *  mapping rows yields an empty preview; `hasMapping` lets the UI say so
   *  rather than render a blank issue. */
  hasMapping: boolean;
}

/**
 * Preview the stock a service/product consumes for `quantity` units performed,
 * with no invoice — reads `stk_consumption` for the product and multiplies each
 * mapped item by `quantity × qty_per_unit`. Mirrors the invoice path's tail so
 * the gauge renders identically; there is no 1:1 retail fallback here (a
 * service consumes what its mapping declares, nothing implicit).
 */
export async function buildServiceIssuePreview(
  ctx: CoreCtx,
  input: { finProductId: string; quantity: number; warehouseId: string },
): Promise<ServicePreview> {
  const quantity = input.quantity > 0 ? input.quantity : 1;
  return withOrgCore(ctx, async (tx) => {
    const [product] = await tx
      .select({ id: finProducts.id, name: finProducts.name, code: finProducts.code })
      .from(finProducts)
      .where(and(eq(finProducts.id, input.finProductId), eq(finProducts.orgId, ctx.tenantId)));
    if (!product) throw new StockError('product not found', 'product_not_found');

    const mappingRows = await tx
      .select({ itemId: stkConsumption.itemId, qtyPerUnit: stkConsumption.qtyPerUnit })
      .from(stkConsumption)
      .where(
        and(
          eq(stkConsumption.orgId, ctx.tenantId),
          eq(stkConsumption.finProductId, input.finProductId),
        ),
      );

    const qtyByItem = new Map<string, number>();
    for (const m of mappingRows)
      qtyByItem.set(m.itemId, (qtyByItem.get(m.itemId) ?? 0) + quantity * Number(m.qtyPerUnit));

    const lines = await previewLinesForItemQtys(tx, ctx.tenantId, qtyByItem, input.warehouseId);
    return {
      productName: product.name ?? input.finProductId,
      productCode: product.code ?? null,
      lines,
      hasMapping: mappingRows.length > 0,
    };
  });
}

export interface CreateServiceIssueInput {
  finProductId: string;
  quantity: number;
  warehouseId: string;
  partyId?: string | null;
  note?: string | null;
  lines: CreateIssueFromInvoiceLine[];
  submit?: boolean;
  actor: Actor;
  /** Generic provenance: 'service' (default, createServiceIssue via the gateway
   *  stock-issue-from-service action) | 'booking' | future 'order'. */
  source?: string;
  /** When set, a same-tx dup guard refuses a second non-cancelled entry for
   *  (source, sourceId) — mirrors the invoice guard. Absent for legacy
   *  'service' issues, which legitimately repeat. */
  sourceId?: string | null;
}

/**
 * Shared insert path for "sourced" issue entries: dup-guards by (source,
 * sourceId) when a sourceId is given, resolves consumption-uom lines to
 * stock qty, and inserts the draft stk_entry + its lines. Extracted from
 * createServiceIssue so createSourcedIssue (POS etc.) doesn't paste a second
 * copy of the same insert logic — both call this.
 */
async function insertSourcedIssueEntry(
  ctx: CoreCtx,
  tx: CoreTx,
  body: {
    source: string;
    sourceId?: string | null;
    warehouseId: string;
    lines: CreateIssueFromInvoiceLine[];
    partyId?: string | null;
    note?: string | null;
    metadata: Record<string, unknown>;
    actor: Actor;
  },
): Promise<StkEntry> {
  if (body.sourceId) {
    const [dup] = await tx
      .select({ id: stkEntries.id })
      .from(stkEntries)
      .where(
        and(
          eq(stkEntries.orgId, ctx.tenantId),
          ne(stkEntries.status, 'cancelled'),
          sql`${stkEntries.metadata}->>'source' = ${body.source}`,
          sql`${stkEntries.metadata}->>'sourceId' = ${body.sourceId}`,
        ),
      );
    if (dup)
      throw new StockError('a stock issue already exists for this source', 'duplicate_source');
  }

  const resolvedLines = await resolveConsumptionLines(tx, ctx.tenantId, body.lines);

  const [row] = await tx
    .insert(stkEntries)
    .values({
      orgId: ctx.tenantId,
      type: 'issue',
      status: 'draft',
      partyId: body.partyId ?? null,
      note: body.note ?? null,
      createdBy: body.actor.id,
      metadata: body.metadata,
    })
    .returning();
  await tx.insert(stkEntryLines).values(
    linesToRows(
      ctx.tenantId,
      row.id,
      resolvedLines.map((l) => ({
        itemId: l.itemId,
        qty: l.qty,
        fromWarehouseId: body.warehouseId,
      })),
    ),
  );
  return row;
}

/**
 * Creates (and optionally submits) an `issue` stk_entry for a service performed
 * for a customer, no invoice required. Same append-only ledger path as the
 * invoice issue; the customer rides `party_id` and the procedure notes ride
 * `note`. metadata `{source:'service', finProductId, quantity}` mirrors the
 * invoice link so the item-detail "issued for" views can find it. Duplicate
 * guard only when `sourceId` is set (booking/order provenance); plain service
 * issues legitimately repeat.
 */
export async function createServiceIssue(
  ctx: CoreCtx,
  input: CreateServiceIssueInput,
): Promise<StkEntry> {
  if (!input.lines.length) throw new StockError('at least one stock line is required', 'no_lines');

  const entry = await withOrgCore(ctx, async (tx) =>
    createServiceIssueInTx(tx, ctx, await lockStockWrite(tx, ctx), input),
  );

  return input.submit ? submitEntry(ctx, entry.id, input.actor) : entry;
}

/** Same-transaction draft service issue (product check, duplicate-source guard); never submits. */
export async function createServiceIssueInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  input: CreateServiceIssueInput,
): Promise<StkEntry> {
  assertStockWriteGuard(tx, ctx, guard);
  if (!input.lines.length) throw new StockError('at least one stock line is required', 'no_lines');
  const [product] = await tx
    .select({ id: finProducts.id, name: finProducts.name })
    .from(finProducts)
    .where(and(eq(finProducts.id, input.finProductId), eq(finProducts.orgId, ctx.tenantId)));
  if (!product) throw new StockError('product not found', 'product_not_found');

  const source = input.source ?? 'service';
  return insertSourcedIssueEntry(ctx, tx, {
    source,
    sourceId: input.sourceId,
    warehouseId: input.warehouseId,
    lines: input.lines,
    partyId: input.partyId,
    note: input.note ?? `Service: ${product.name}`,
    metadata: {
      source,
      finProductId: input.finProductId,
      quantity: input.quantity,
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
    },
    actor: input.actor,
  });
}

export interface CreateSourcedIssueInput {
  /** Provenance, e.g. 'pos' | 'pos_refill' consumers. Dup-guarded with sourceId. */
  source: string;
  sourceId: string;
  warehouseId: string;
  lines: CreateIssueFromInvoiceLine[];
  partyId?: string | null;
  note?: string | null;
  submit?: boolean;
  actor: Actor;
  /** Extra metadata merged into the entry's provenance blob. */
  metadata?: Record<string, unknown>;
}

/**
 * Generic multi-line sourced issue — the POS ticket service (and future
 * sourced consumers) post one `issue` entry with `{source, sourceId, ...}`
 * provenance via this. Same insert path as createServiceIssue
 * (insertSourcedIssueEntry) minus the single-finProductId coupling; the
 * dup guard always applies (sourceId is required here, unlike the optional
 * one on createServiceIssue).
 */
export async function createSourcedIssue(
  ctx: CoreCtx,
  input: CreateSourcedIssueInput,
): Promise<StkEntry> {
  if (!input.lines.length) throw new StockError('at least one stock line is required', 'no_lines');

  const entry = await withOrgCore(ctx, async (tx) =>
    createSourcedIssueInTx(tx, ctx, await lockStockWrite(tx, ctx), input),
  );

  return input.submit ? submitEntry(ctx, entry.id, input.actor) : entry;
}

/** Same-transaction draft sourced issue (duplicate-source guard included); the caller submits it in the same tx if wanted. */
export async function createSourcedIssueInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  input: CreateSourcedIssueInput,
): Promise<StkEntry> {
  assertStockWriteGuard(tx, ctx, guard);
  if (!input.lines.length) throw new StockError('at least one stock line is required', 'no_lines');
  return insertSourcedIssueEntry(ctx, tx, {
    source: input.source,
    sourceId: input.sourceId,
    warehouseId: input.warehouseId,
    lines: input.lines,
    partyId: input.partyId,
    note: input.note,
    metadata: { source: input.source, sourceId: input.sourceId, ...input.metadata },
    actor: input.actor,
  });
}

export interface CreateIssueFromInvoiceLine {
  itemId: string;
  /** Stock uom — ignored when `qtyConsumption` is present (server converts
   *  authoritatively instead of trusting the client's arithmetic). */
  qty: number;
  /** Optional: qty in the item's CONSUMPTION uom. When set, wins over `qty`. */
  qtyConsumption?: number | null;
}

export interface CreateIssueFromInvoiceInput {
  invoiceId: string;
  warehouseId: string;
  lines: CreateIssueFromInvoiceLine[];
  submit?: boolean;
  actor: Actor;
}

function invoiceLineIdentity(
  lines: {
    itemId: string;
    qty: number | string;
    fromWarehouseId: string | null;
    toWarehouseId: string | null;
  }[],
): string[] {
  return lines
    .map((line) =>
      JSON.stringify([
        line.itemId.trim().toLowerCase(),
        Number(line.qty),
        line.fromWarehouseId?.trim().toLowerCase() ?? null,
        line.toWarehouseId?.trim().toLowerCase() ?? null,
      ]),
    )
    .sort();
}

/** Invoice-row locking serializes creation; the partial unique index is the
 * database-wide final boundary. A matching draft resumes; a matching submitted
 * issue returns its committed identity. Cancelled history remains append-only.
 * Missing source labels on legacy invoice issues do not bypass the identity. */
// TODO(handoff): Qualify separate-connection invoice/stock crash races in plan 10-03 before rollout; embedded PostgreSQL verifies predicates and replay but not multi-process contention. See meta proposals/2026-09-08-platform-qc-remediation.md (HDS-06).
export async function createIssueFromInvoice(
  ctx: CoreCtx,
  input: CreateIssueFromInvoiceInput,
): Promise<StkEntry> {
  if (!input.lines.length) throw new StockError('at least one stock line is required', 'no_lines');
  // PostgreSQL accepts additional UUID spellings. Restrict item/warehouse inputs
  // before draft creation so conversion-map lookups and persisted line identity
  // cannot disagree. Invoice identity is taken from its actual locked DB row.
  const canonicalId = (value: string): string => {
    const id = value.trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
      throw new StockError('item and warehouse IDs must use grouped UUID spelling', 'invalid_line');
    return id;
  };
  input = {
    ...input,
    warehouseId: canonicalId(input.warehouseId),
    lines: input.lines.map((line) => ({ ...line, itemId: canonicalId(line.itemId) })),
  };

  const { entry, expectedLines, invoiceId } = await withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const [invoice] = await tx
      .select({ id: finInvoices.id, providerRef: finInvoices.providerRef })
      .from(finInvoices)
      .where(and(eq(finInvoices.id, input.invoiceId), eq(finInvoices.orgId, ctx.tenantId)))
      .for('update');
    if (!invoice) throw new StockError('invoice not found', 'invoice_not_found');

    const [dup] = await tx
      .select()
      .from(stkEntries)
      .where(
        and(
          eq(stkEntries.orgId, ctx.tenantId),
          eq(stkEntries.type, 'issue'),
          inArray(stkEntries.status, ['draft', 'submitted']),
          sql`lower(btrim(${stkEntries.metadata}->>'invoiceId')) = ${invoice.id}`,
        ),
      );

    const resolvedLines = await resolveConsumptionLines(tx, ctx.tenantId, input.lines);
    if (resolvedLines.some((line) => !Number.isFinite(line.qty) || line.qty <= 0))
      throw new StockError('issue quantities must be positive finite values', 'invalid_line');
    const expected = invoiceLineIdentity(
      resolvedLines.map((line) => ({
        ...line,
        fromWarehouseId: input.warehouseId,
        toWarehouseId: null,
      })),
    );
    if (dup) {
      const existing = await tx
        .select()
        .from(stkEntryLines)
        .where(and(eq(stkEntryLines.entryId, dup.id), eq(stkEntryLines.orgId, ctx.tenantId)));
      // Match the persisted effect, never silently replace an existing draft.
      // Stable sorting accepts reorderings but preserves distinct/split line intent.
      const actual = invoiceLineIdentity(existing);
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new StockError(
          'invoice issue retry has a different stock payload',
          'duplicate_invoice',
        );
      return { entry: dup, expectedLines: expected, invoiceId: invoice.id };
    }

    const [row] = await tx
      .insert(stkEntries)
      .values({
        orgId: ctx.tenantId,
        type: 'issue',
        status: 'draft',
        note: `Invoice issue: ${invoice.providerRef}`,
        createdBy: input.actor.id,
        metadata: {
          source: 'invoice',
          invoiceId: invoice.id,
          providerRef: invoice.providerRef,
        },
      })
      .returning();
    await tx.insert(stkEntryLines).values(
      linesToRows(
        ctx.tenantId,
        row.id,
        resolvedLines.map((l) => ({
          itemId: l.itemId,
          qty: l.qty,
          fromWarehouseId: input.warehouseId,
        })),
      ),
    );
    return { entry: row, expectedLines: expected, invoiceId: invoice.id };
  });

  return input.submit
    ? submitEntryOwning(ctx, entry.id, input.actor, {
        acceptSubmitted: true,
        expectedInvoice: { invoiceId, lines: expectedLines },
      })
    : entry;
}

export interface EntryByInvoiceSummary {
  id: string;
  humanId: string | null;
  status: string;
  type: string;
  postedAt: Date | null;
}

/** Most recent stk_entry linked to this invoice via metadata.invoiceId (any
 *  status — the invoice-detail card wants to show "cancelled" too, not just
 *  hide it), or null when none exists yet. */
export async function findEntryByInvoice(
  ctx: CoreCtx,
  invoiceId: string,
): Promise<EntryByInvoiceSummary | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({
        id: stkEntries.id,
        humanId: stkEntries.humanId,
        status: stkEntries.status,
        type: stkEntries.type,
        postedAt: stkEntries.postedAt,
      })
      .from(stkEntries)
      .where(
        and(
          eq(stkEntries.orgId, ctx.tenantId),
          sql`lower(btrim(${stkEntries.metadata}->>'invoiceId')) = ${invoiceId.trim().toLowerCase()}`,
        ),
      )
      .orderBy(desc(stkEntries.createdAt))
      .limit(1);
    return row ?? null;
  });
}

/** Latest NON-cancelled entry stamped with metadata {source, sourceId} — the
 *  booking realize path's retry/idempotency anchor (a draft left behind by a
 *  negative-stock failure is found and re-submitted instead of duplicated). */
export function findEntryBySource(
  ctx: CoreCtx,
  source: string,
  sourceId: string,
): Promise<StkEntry | null> {
  return withOrgCore(ctx, (tx) => findEntryBySourceInTx(tx, ctx, source, sourceId));
}

export async function findEntryBySourceInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  source: string,
  sourceId: string,
): Promise<StkEntry | null> {
  const [row] = await tx
    .select()
    .from(stkEntries)
    .where(
      and(
        eq(stkEntries.orgId, ctx.tenantId),
        ne(stkEntries.status, 'cancelled'),
        sql`${stkEntries.metadata}->>'source' = ${source}`,
        sql`${stkEntries.metadata}->>'sourceId' = ${sourceId}`,
      ),
    )
    .orderBy(desc(stkEntries.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * Daily ledger flow for the overview charts (`buildStockSeries`): Σ value_delta
 * per day plus the value of `issue` entries (consumption at cost — transfers
 * and adjustments are not "use"). Days are bucketed in the org's timezone-less
 * UTC date, matching `buildStockSeries`'s day keys.
 */
export async function getStockDailyFlow(ctx: CoreCtx, days: number): Promise<StockDailyFlow[]> {
  return withOrgCore(ctx, async (tx) => {
    const rows = (await tx.execute(sql`
      select to_char(l.posted_at at time zone 'UTC', 'YYYY-MM-DD') as day,
             sum(l.value_delta)::float8 as value_delta,
             sum(case when e.type = 'issue' then -l.value_delta else 0 end)::float8 as used_value
        from stk_ledger l
        join stk_entries e on e.id = l.entry_id and e.org_id = l.org_id
       where l.org_id = ${ctx.tenantId}
         and l.posted_at >= now() - (${days}::int * interval '1 day')
       group by 1
       order by 1`)) as unknown as Array<{ day: string; value_delta: number; used_value: number }>;
    return rows.map((r) => ({
      day: r.day,
      valueDelta: Number(r.value_delta) || 0,
      usedValue: Number(r.used_value) || 0,
    }));
  });
}
