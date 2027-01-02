/**
 * Consumption accruals — potential (committed) stock spend vs realized spend.
 *
 * A booked service accrues its expected consumption ('open'); completion
 * realizes it into a posted stk_entry (via the existing createServiceIssue →
 * submitEntry path — this module NEVER writes the real ledger itself); cancel /
 * no-show releases it. All functions are plain ctx-level withOrgCore functions
 * called AFTER the booking tx commits (a statement error inside a PG tx poisons
 * the whole tx, so "fail-soft inside the booking tx" is impossible) — booking
 * call sites wrap them in try/catch, and business no-ops (no mapping, no
 * warehouse, already settled) return 0 instead of throwing.
 *
 * Design: docs/superpowers/specs/2026-07-05-consumption-accrual-scheduling-stock-design.md
 */
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  stkAccruals,
  stkBins,
  stkConsumption,
  stkEntryLines,
  stkItemComponents,
  stkItems,
  stkWarehouses,
  type StkAccrual,
  type StkEntry,
} from '$server/db/pg-schema/stock';
import {
  binKey,
  consumptionToStockQty,
  edgesByParent,
  explodeToStockLeaves,
  round4,
} from './stock.logic';
import {
  checkpointBookingFacts,
  checkpointsForBins,
  stockCheckpointsEnabled,
  stockCheckpointTimeZone,
} from './stock-checkpoints';
import { stkAccrualInserts } from '$server/db/pg-schema/stock-cost';
import { settleCheckpointBookingAccruals } from './stock-booking-settlement';
import { operationalIssueValues, totalOperationalIssue } from './stock-cost-operational';
import { memoRequest } from '$server/db/request-memo';
import { isLiveBookingStatus } from '$lib/components/scheduling/booking-lifecycle';
import { liveSaleMarkInTx, type SalePartItem, type SaleStockMark } from './pos/sale-appointments';
import { defaultWarehouseInTx } from './stock-low';
import {
  addBookingShortageInTx,
  coverShortLinesInTx,
  flagBookingShortageInTx,
  publicShortageItems,
  readBookingStockMarksInTx,
  shortageItemsInTx,
  shortageMessage,
  stockShortfallsInTx,
  type BookingShortage,
  type BookingStockWarning,
  type StockShortfallLine,
} from './stock-shortage';
import {
  readBookingStockWorkInTx,
  settleStockWorkInTx,
  stockWorkPayloadSchema,
  stockWorkEnabledInTx,
} from './stock-work-intents.service';
import {
  assertStockWriteGuard,
  buildServiceIssuePreview,
  createServiceIssueInTx,
  deleteDraftEntryInTx,
  findEntryBySourceInTx,
  lockStockWrite,
  submitEntryInTx,
  StockError,
  type StockWriteGuard,
  type Actor,
  type CreateIssueFromInvoiceLine,
  type InvoicePreviewLine,
} from './stock.service';

export { defaultWarehouseInTx };

export interface AccrualLineInput {
  itemId: string;
  qtyConsumption: number;
}

/** Org's flagged default warehouse, else the earliest-created, else null.
 *  GET-only memoisation (brief-debloat-c §3): pos/catalog's listSellables
 *  and recipe-availability helpers each resolve this independently within
 *  one request — a no-op passthrough outside a GET (see requestMemoHandle),
 *  so write call sites (ticket/accrual admission) are unaffected. */
export function resolveDefaultWarehouse(ctx: CoreCtx): Promise<string | null> {
  return memoRequest(`default-warehouse:${ctx.tenantId}`, () =>
    withOrgCore(ctx, (tx) => defaultWarehouseInTx(tx, ctx.tenantId)),
  );
}

export interface AccrueInput {
  source: string;
  sourceId: string;
  finProductId: string | null;
  warehouseId?: string | null;
  /** Adjusted lines from the UI; absent → defaults from stk_consumption. */
  lines?: AccrualLineInput[] | null;
  /** Units of service for the defaults path (bookings are always 1). */
  quantity?: number;
  /** A post-commit booking creation must not overwrite a later service edit. */
  expectedBookingEventTypeId?: string;
  recipeAnswers?: RecipeAnswer[];
}

export type RecipeAnswer = { parentItemId: string; group: string; childItemId: string | null };
export type RecipePrompt = {
  parentItemId: string;
  group: string;
  label: string;
  optional: boolean;
  options: { id: string; name: string }[];
};
export class StockRecipeChoiceRequired extends StockError {
  constructor(readonly prompts: RecipePrompt[]) {
    super('this recipe needs an explicit ingredient choice', 'choice_required');
  }
}

/**
 * (Re)accrue the open consumption set for a source. Replaces existing OPEN
 * rows (idempotent re-adjust); a source with any realized/released row is
 * settled and never resurrected. Returns rows written; 0 = logical no-op.
 */
export async function accrueConsumption(ctx: CoreCtx, input: AccrueInput): Promise<number> {
  return withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const orgId = ctx.tenantId;
    let creationRows: PlannedAccrual[] | undefined;
    if (input.source === 'booking' && input.expectedBookingEventTypeId !== undefined) {
      const [booking] = await tx
        .select({
          eventTypeId: schedBookings.eventTypeId,
          productId: schedBookings.productId,
          status: schedBookings.status,
        })
        .from(schedBookings)
        .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, input.sourceId)))
        .for('update');
      if (
        !booking ||
        !isLiveBookingStatus(booking.status) ||
        booking.productId !== input.finProductId ||
        booking.eventTypeId !== input.expectedBookingEventTypeId
      )
        return 0;
      const intent = await readBookingStockWorkInTx(tx, ctx, input.sourceId);
      if (intent) {
        if (intent.state !== 'pending') return 0;
        const parsed = stockWorkPayloadSchema.safeParse(intent.payload);
        if (
          !parsed.success ||
          parsed.data.kind !== 'booking_accrue' ||
          parsed.data.eventTypeId !== booking.eventTypeId ||
          parsed.data.productId !== booking.productId ||
          parsed.data.rows.some(
            (row) =>
              row.orgId !== orgId ||
              row.sourceId !== input.sourceId ||
              row.finProductId !== booking.productId,
          )
        ) {
          await settleStockWorkInTx(
            tx,
            ctx,
            input.source,
            input.sourceId,
            'blocked',
            'invalid_stock_intent',
          );
          return 0;
        }
        if (parsed.data.resolutionFailed) {
          await settleStockWorkInTx(
            tx,
            ctx,
            input.source,
            input.sourceId,
            'blocked',
            'recipe_resolution_failed',
          );
          return 0;
        }
        creationRows = parsed.data.rows;
      }
    }
    const existing = await tx
      .select({ id: stkAccruals.id, status: stkAccruals.status })
      .from(stkAccruals)
      .where(
        and(
          eq(stkAccruals.orgId, orgId),
          eq(stkAccruals.source, input.source),
          eq(stkAccruals.sourceId, input.sourceId),
        ),
      );
    if (existing.some((r) => r.status !== 'open')) {
      await settleStockWorkInTx(
        tx,
        ctx,
        input.source,
        input.sourceId,
        'settled',
        null,
        'booking_accrue',
      );
      return 0; // settled — never resurrect
    }

    if (
      creationRows !== undefined &&
      (existing.length || (await findEntryBySourceInTx(tx, ctx, input.source, input.sourceId)))
    ) {
      await settleStockWorkInTx(
        tx,
        ctx,
        input.source,
        input.sourceId,
        'settled',
        null,
        'booking_accrue',
      );
      return 0;
    }

    const rows = creationRows ?? (await planAccrualRows(tx, orgId, input, false));
    if (!rows.length) {
      await settleStockWorkInTx(
        tx,
        ctx,
        input.source,
        input.sourceId,
        'settled',
        null,
        'booking_accrue',
      );
      return 0; // all lines unknown → treat as malformed input, do NOT wipe the open set
    }

    await tx
      .delete(stkAccruals)
      .where(
        and(
          eq(stkAccruals.orgId, orgId),
          eq(stkAccruals.source, input.source),
          eq(stkAccruals.sourceId, input.sourceId),
          eq(stkAccruals.status, 'open'),
        ),
      );
    await insertPlannedAccrualsInTx(tx, rows);
    await settleStockWorkInTx(
      tx,
      ctx,
      input.source,
      input.sourceId,
      'settled',
      null,
      'booking_accrue',
    );
    return rows.length;
  });
}

export type PlannedAccrual = Pick<
  StkAccrual,
  | 'orgId'
  | 'source'
  | 'sourceId'
  | 'finProductId'
  | 'itemId'
  | 'warehouseId'
  | 'qtyConsumption'
  | 'qty'
  | 'estUnitCost'
  | 'estValue'
> & {
  /** Id of the last movement of the bin, read with `estUnitCost` ('0': none yet). Absent: unknown. */
  ledgerPosition?: string;
};

/** The only writer of new estimates. Rate and position are stored as they were planned together. */
export async function insertPlannedAccrualsInTx(tx: CoreTx, rows: PlannedAccrual[]) {
  await tx
    .insert(stkAccrualInserts)
    .values(rows.map((row) => ({ ...row, ledgerPosition: row.ledgerPosition ?? null })));
}

/** Read-only creation basis, stored by the owning booking transaction. */
export async function planBookingAccrualSnapshotInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: AccrueInput,
): Promise<PlannedAccrual[]> {
  if (!(await stockWorkEnabledInTx(tx, ctx))) return [];
  return planAccrualRows(tx, ctx.tenantId, input, false);
}

/** Read-only: the reservation `input` would write. */
export async function planAccrualRows(
  tx: CoreTx,
  orgId: string,
  input: AccrueInput,
  strict: boolean,
): Promise<PlannedAccrual[]> {
  const warehouseId = input.warehouseId ?? (await defaultWarehouseInTx(tx, orgId));
  if (!warehouseId && !strict) return [];

  let lines = (input.lines ?? []).filter((l) => l.qtyConsumption > 0);
  if (!lines.length) {
    if (!input.finProductId) return [];
    const quantity = input.quantity && input.quantity > 0 ? input.quantity : 1;
    const mapping = await tx
      .select({ itemId: stkConsumption.itemId, qtyPerUnit: stkConsumption.qtyPerUnit })
      .from(stkConsumption)
      .where(
        and(eq(stkConsumption.orgId, orgId), eq(stkConsumption.finProductId, input.finProductId)),
      );
    const byItem = new Map<string, number>();
    for (const m of mapping)
      byItem.set(m.itemId, (byItem.get(m.itemId) ?? 0) + quantity * Number(m.qtyPerUnit));
    lines = [...byItem]
      .filter(([, q]) => q > 0) // a 0-qty mapping accrues nothing
      .map(([itemId, qtyConsumption]) => ({ itemId, qtyConsumption }));
  }
  if (!lines.length) return []; // unmapped product

  // Slice 1b: a mapped item may itself be a RECIPE — expand to stock leaves so
  // a booked composite accrues its ingredients. Done inline on `tx` rather
  // than via pos.service's helper because withOrgCore does not nest.
  // Identity when nothing is composed, so existing accruals are untouched.
  const edgeRows = await tx
    .select({
      parentItemId: stkItemComponents.parentItemId,
      childItemId: stkItemComponents.childItemId,
      optional: stkItemComponents.optional,
      choiceGroup: stkItemComponents.choiceGroup,
      qty: stkItemComponents.qty,
    })
    .from(stkItemComponents)
    .where(eq(stkItemComponents.orgId, orgId));
  if (edgeRows.length) {
    // Booking corrections cannot silently default an optional ingredient or choose
    // a substitute. Only graph edges reachable from this recipe are relevant.
    let selectedEdges = edgeRows;
    const emptyParents = new Set<string>();
    if (strict) {
      const work = lines.map((line) => line.itemId);
      const visited = new Set<string>();
      const edges = new Map<string, typeof edgeRows>();
      const replies = new Map(
        (input.recipeAnswers ?? []).map((answer) => [
          JSON.stringify([answer.parentItemId, answer.group]),
          answer,
        ]),
      );
      const acceptedEdges: typeof edgeRows = [];
      const unresolved: {
        parentItemId: string;
        group: string;
        label: string;
        optional: boolean;
        ids: string[];
      }[] = [];
      if (replies.size !== (input.recipeAnswers ?? []).length)
        throw new StockError('duplicate ingredient decision', 'manual_review');
      for (const row of edgeRows) {
        const siblings = edges.get(row.parentItemId);
        if (siblings) siblings.push(row);
        else edges.set(row.parentItemId, [row]);
      }
      for (const id of work) {
        if (visited.has(id)) continue;
        visited.add(id);
        const children = edges.get(id) ?? [];
        const groups = new Map<string, { optional: boolean; rows: typeof edgeRows }>();
        for (const edge of children) {
          if (edge.optional || edge.choiceGroup) {
            const group = edge.choiceGroup
              ? `group:${edge.choiceGroup}`
              : `optional:${edge.childItemId}`;
            const current = groups.get(group);
            if (current) current.rows.push(edge);
            else groups.set(group, { optional: !edge.choiceGroup, rows: [edge] });
            continue;
          }
          acceptedEdges.push(edge);
          work.push(edge.childItemId);
        }
        for (const [group, info] of groups) {
          const key = JSON.stringify([id, group]);
          const answer = replies.get(key);
          const selected = info.rows.find((edge) => edge.childItemId === answer?.childItemId);
          if (!answer || (!selected && !(info.optional && answer.childItemId === null))) {
            unresolved.push({
              parentItemId: id,
              group,
              label: info.rows[0]?.choiceGroup ?? '',
              optional: info.optional,
              ids: info.rows.map((edge) => edge.childItemId).sort(),
            });
            continue;
          }
          replies.delete(key);
          if (selected) {
            acceptedEdges.push(selected);
            work.push(selected.childItemId);
          }
        }
        if (children.length && !acceptedEdges.some((edge) => edge.parentItemId === id))
          emptyParents.add(id);
      }
      if (unresolved.length) {
        const allIds = [...new Set(unresolved.flatMap((option) => option.ids))];
        const names = new Map(
          (
            await tx
              .select({ id: stkItems.id, name: stkItems.name })
              .from(stkItems)
              .where(and(eq(stkItems.orgId, orgId), inArray(stkItems.id, allIds)))
          ).map((item) => [item.id, item.name]),
        );
        throw new StockRecipeChoiceRequired(
          unresolved.map(({ ids, ...prompt }) => ({
            ...prompt,
            options: ids.map((id) => ({ id, name: names.get(id) ?? id })),
          })),
        );
      }
      if (replies.size) throw new StockError('ingredient choice no longer exists', 'manual_review');
      // A recipe with all optional components explicitly omitted doesn't
      // become a stock leaf just because its selected edge list is empty.
      selectedEdges = acceptedEdges;
      lines = lines.filter((line) => !emptyParents.has(line.itemId));
    }
    const byParent = edgesByParent(
      selectedEdges.map((e) => ({
        parentItemId: e.parentItemId,
        childItemId: e.childItemId,
        qty: Number(e.qty),
      })),
    );
    const involved = new Set<string>([
      ...lines.map((l) => l.itemId),
      ...edgeRows.flatMap((e) => [e.parentItemId, e.childItemId]),
    ]);
    const flagRows = await tx
      .select({ id: stkItems.id, isStockItem: stkItems.isStockItem })
      .from(stkItems)
      .where(and(eq(stkItems.orgId, orgId), inArray(stkItems.id, [...involved])));
    const stockFlag = new Map(flagRows.map((r) => [r.id, r.isStockItem]));
    for (const parentId of emptyParents) stockFlag.set(parentId, false);
    const expanded = new Map<string, number>();
    for (const l of lines) {
      explodeToStockLeaves(
        l.itemId,
        l.qtyConsumption,
        byParent,
        (id) => stockFlag.get(id) ?? true,
        expanded,
      );
    }
    lines = [...expanded].map(([itemId, qtyConsumption]) => ({ itemId, qtyConsumption }));
    if (!lines.length) return []; // everything expanded to non-stock leaves
  }

  if (!warehouseId) throw new StockError('no warehouse for this recipe', 'no_warehouse');
  const itemIds = [...new Set(lines.map((l) => l.itemId))];
  const items = await tx
    .select({ id: stkItems.id, unitsPerStockUom: stkItems.unitsPerStockUom })
    .from(stkItems)
    .where(and(eq(stkItems.orgId, orgId), inArray(stkItems.id, itemIds)));
  const upsByItem = new Map(
    items.map((i) => [i.id, i.unitsPerStockUom == null ? null : Number(i.unitsPerStockUom)]),
  );
  if (strict && items.length !== itemIds.length)
    throw new StockError('recipe references unknown stock items', 'manual_review');
  const bins = await tx
    .select({
      itemId: stkBins.itemId,
      valuationRate: stkBins.valuationRate,
      // Same statement as the rate, so both describe one moment.
      ledgerPosition: sql<string>`(select coalesce(max(l.id),0)::text from stk_ledger l where l.org_id=${orgId} and l.item_id=stk_bins.item_id and l.warehouse_id=stk_bins.warehouse_id)`,
    })
    .from(stkBins)
    .where(
      and(
        eq(stkBins.orgId, orgId),
        eq(stkBins.warehouseId, warehouseId),
        inArray(stkBins.itemId, itemIds),
      ),
    );
  const rateByItem = new Map(bins.map((b) => [b.itemId, Number(b.valuationRate)]));
  const positionByItem = new Map(bins.map((b) => [b.itemId, b.ledgerPosition]));

  const rows = lines
    .filter((l) => upsByItem.has(l.itemId)) // unknown item id → skip, not fail
    .map((l) => {
      const qty = round4(
        consumptionToStockQty(
          { unitsPerStockUom: upsByItem.get(l.itemId) ?? null },
          l.qtyConsumption,
        ),
      );
      const rate = rateByItem.get(l.itemId) ?? 0;
      return {
        orgId,
        source: input.source,
        sourceId: input.sourceId,
        finProductId: input.finProductId,
        itemId: l.itemId,
        warehouseId,
        qtyConsumption: String(l.qtyConsumption),
        qty: String(qty),
        estUnitCost: String(rate),
        estValue: String(round4(qty * rate)),
        ledgerPosition: positionByItem.get(l.itemId) ?? '0',
      };
    });
  if (strict && rows.some((row) => !Number.isFinite(Number(row.qty)) || Number(row.qty) <= 0))
    throw new StockError('recipe quantities are not usable in stock units', 'manual_review');
  return rows;
}

/** Read-only default recipe. Empty means replace with no reservation, not leave the old set open. */
export function planBookingReservationInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: {
    bookingId: string;
    productId: string | null;
    warehouseId?: string | null;
    recipeAnswers?: RecipeAnswer[];
  },
): Promise<PlannedAccrual[]> {
  return planAccrualRows(
    tx,
    ctx.tenantId,
    {
      source: 'booking',
      sourceId: input.bookingId,
      finProductId: input.productId,
      warehouseId: input.warehouseId,
      recipeAnswers: input.recipeAnswers,
    },
    true,
  );
}

/** Caller owns the booking row and stock gate. Never overwrite settled history. */
export async function replaceOpenBookingReservationInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  bookingId: string,
  rows: PlannedAccrual[],
  options?: { archiveReleasedOverlap: true },
): Promise<StkAccrual[]> {
  assertStockWriteGuard(tx, ctx, guard);
  const source = and(
    eq(stkAccruals.orgId, ctx.tenantId),
    eq(stkAccruals.source, 'booking'),
    eq(stkAccruals.sourceId, bookingId),
  );
  const existing = await tx.select({ status: stkAccruals.status }).from(stkAccruals).where(source);
  if (
    existing.some(
      (row) =>
        row.status !== 'open' && !(options?.archiveReleasedOverlap && row.status === 'released'),
    )
  )
    throw new StockError('booking stock is already settled', 'manual_review');
  if (
    rows.some(
      (row) => row.orgId !== ctx.tenantId || row.source !== 'booking' || row.sourceId !== bookingId,
    )
  )
    throw new StockError('recipe belongs to a different source', 'manual_review');
  await tx.delete(stkAccruals).where(and(source, eq(stkAccruals.status, 'open')));
  // Preserve the active source/item uniqueness and every old SQL conflict
  // arbiter. The correction must store these complete released rows in its
  // immutable receipt before the surrounding transaction can commit.
  const archived =
    options?.archiveReleasedOverlap && rows.length
      ? await tx
          .delete(stkAccruals)
          .where(
            and(
              source,
              eq(stkAccruals.status, 'released'),
              inArray(
                stkAccruals.itemId,
                rows.map((row) => row.itemId),
              ),
            ),
          )
          .returning()
      : [];
  if (rows.length) await insertPlannedAccrualsInTx(tx, rows);
  await settleStockWorkInTx(tx, ctx, 'booking', bookingId, 'superseded', null, 'booking_accrue');
  return archived;
}

/** Cancel / no-show path: open rows → released. Idempotent. */
export function releaseAccruals(ctx: CoreCtx, source: string, sourceId: string): Promise<number> {
  return withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const released = await releaseAccrualsInTx(tx, ctx, source, sourceId);
    await settleStockWorkInTx(tx, ctx, source, sourceId, 'settled', null, 'booking_release');
    return released;
  });
}

export async function releaseAccrualsInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  source: string,
  sourceId: string,
): Promise<number> {
  const rows = await tx
    .update(stkAccruals)
    .set({ status: 'released', releasedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(stkAccruals.orgId, ctx.tenantId),
        eq(stkAccruals.source, source),
        eq(stkAccruals.sourceId, sourceId),
        eq(stkAccruals.status, 'open'),
      ),
    )
    .returning({ id: stkAccruals.id });
  return rows.length;
}

export interface AccrualPreviewLine extends InvoicePreviewLine {
  /** Σ open-accrual stock-uom qty for (item, warehouse), excluding excludeSource. */
  committedOther: number;
  /** available − committedOther. Warn (not block) when a line's qty exceeds it. */
  atp: number;
}

export interface AccrualPreview {
  productName: string;
  productCode: string | null;
  warehouseId: string;
  hasMapping: boolean;
  lines: AccrualPreviewLine[];
}

/**
 * Gauge-ready preview of what booking `quantity` units of a service will
 * commit: the service-issue preview plus committed-elsewhere and ATP per line.
 * Warehouse defaults server-side. Throws StockError('no_warehouse') only here
 * (a preview with nowhere to look is a real error; accrue itself no-ops).
 */
export async function buildAccrualPreview(
  ctx: CoreCtx,
  input: {
    finProductId: string;
    quantity: number;
    warehouseId?: string | null;
    excludeSource?: { source: string; sourceId: string } | null;
  },
): Promise<AccrualPreview> {
  const warehouseId = input.warehouseId ?? (await resolveDefaultWarehouse(ctx));
  if (!warehouseId) throw new StockError('no warehouse configured', 'no_warehouse');
  const preview = await buildServiceIssuePreview(ctx, {
    finProductId: input.finProductId,
    quantity: input.quantity,
    warehouseId,
  });
  const itemIds = preview.lines.map((l) => l.itemId);
  const committed = itemIds.length
    ? await withOrgCore(ctx, (tx) =>
        tx
          .select({
            itemId: stkAccruals.itemId,
            total: sql<string>`coalesce(sum(${stkAccruals.qty}), 0)`,
          })
          .from(stkAccruals)
          .where(
            and(
              eq(stkAccruals.orgId, ctx.tenantId),
              eq(stkAccruals.warehouseId, warehouseId),
              inArray(stkAccruals.itemId, itemIds),
              eq(stkAccruals.status, 'open'),
              ...(input.excludeSource
                ? [
                    sql`not (${stkAccruals.source} = ${input.excludeSource.source} and ${stkAccruals.sourceId} = ${input.excludeSource.sourceId})`,
                  ]
                : []),
            ),
          )
          .groupBy(stkAccruals.itemId),
      )
    : [];
  const committedByItem = new Map(committed.map((c) => [c.itemId, Number(c.total)]));
  return {
    productName: preview.productName,
    productCode: preview.productCode,
    warehouseId,
    hasMapping: preview.hasMapping,
    lines: preview.lines.map((l) => {
      const committedOther = committedByItem.get(l.itemId) ?? 0;
      return { ...l, committedOther, atp: round4(l.available - committedOther) };
    }),
  };
}

export interface RealizeResult {
  entry: StkEntry | null;
  realized: number;
  /** With `items` and no `draft`: the appointment was short, what was left is posted (`entry`, null
   *  when nothing was) and the rest is flagged on it. Otherwise the issue could not POST: an older
   *  draft stands (`draft`), accruals stay open and re-calling realizeAccruals retries it. */
  stockWarning: BookingStockWarning | null;
  /** Spec 133: the appointment's supplies already left with this sale, so nothing was issued. */
  issuedAtSale?: SaleStockMark;
}

/** Spec 133: the sale whose stock movement already carried this appointment's supplies, if any. */
export function bookingIssuedAtSale(
  ctx: CoreCtx,
  bookingId: string,
): Promise<SaleStockMark | null> {
  return withOrgCore(ctx, (tx) => liveSaleMarkInTx(tx, ctx.tenantId, bookingId));
}

/**
 * Spec 133 R8: the sale whose movement carried these appointments' supplies
 * was voided and that movement reversed, so each appointment gets its own
 * consumption back. A live one reserves again (its released rows reopen, or
 * its recipe accrues); a completed one issues once now. One that already
 * issued its own (`twice`) gets nothing more. Cancelled ones stay released.
 * When the sale had carried only a part, a completed one already issued or
 * flagged the rest: the part that came back is flagged on it too.
 */
export async function restoreAfterSaleVoid(
  ctx: CoreCtx,
  bookings: {
    id: string;
    status: string;
    productId: string | null;
    twice: boolean;
    part?: SalePartItem[] | null;
  }[],
  actor: Actor,
): Promise<void> {
  for (const b of bookings) {
    if (b.twice || !b.productId || ['cancelled', 'rejected', 'no_show'].includes(b.status))
      continue;
    const { part } = b;
    if (part && b.status === 'completed') {
      await withOrgCore(ctx, async (tx) => {
        await lockStockWrite(tx, ctx);
        const [now] = await tx
          .select({ status: schedBookings.status })
          .from(schedBookings)
          .where(and(eq(schedBookings.orgId, ctx.tenantId), eq(schedBookings.id, b.id)))
          .for('update');
        if (now?.status === 'completed') await addBookingShortageInTx(tx, ctx.tenantId, b.id, part);
      });
      continue;
    }
    const reopened = await withOrgCore(ctx, async (tx) => {
      await lockStockWrite(tx, ctx);
      return tx
        .update(stkAccruals)
        .set({ status: 'open', releasedAt: null, updatedAt: new Date() })
        .where(
          and(
            eq(stkAccruals.orgId, ctx.tenantId),
            eq(stkAccruals.source, 'booking'),
            eq(stkAccruals.sourceId, b.id),
            eq(stkAccruals.status, 'released'),
          ),
        )
        .returning({ id: stkAccruals.id });
    });
    // TODO(handoff): this re-accrual still trusts `b.productId` read before the gates (a
    // reservation only; the issue below re-reads under them). See minion-meta
    // proposals/2026-12-10-pos245-completion-freshness-open-ends.md.
    if (!reopened.length)
      await accrueConsumption(ctx, {
        source: 'booking',
        sourceId: b.id,
        finProductId: b.productId,
      });
    if (b.status === 'completed')
      await withOrgCore(ctx, async (tx) => {
        const guard = await lockStockWrite(tx, ctx);
        // `b` was read before these gates: issue only if the appointment is still
        // completed with the same service, re-read under its row lock.
        const [now] = await tx
          .select({ status: schedBookings.status, productId: schedBookings.productId })
          .from(schedBookings)
          .where(and(eq(schedBookings.orgId, ctx.tenantId), eq(schedBookings.id, b.id)))
          .for('update');
        if (now?.status !== 'completed' || now.productId !== b.productId) return;
        await realizeAccrualsInTx(tx, ctx, guard, {
          source: 'booking',
          sourceId: b.id,
          finProductId: b.productId,
          actor,
        });
      });
  }
}

export interface RealizeInput {
  source: string;
  sourceId: string;
  /** Completion-dialog adjustments: absent/null → the open accruals as-is; [] → confirmed nothing used (release, no entry); non-empty → issue those lines. */
  lines?: CreateIssueFromInvoiceLine[] | null;
  expectedCheckpointItems?: readonly string[];
  warehouseId?: string | null;
  /** Fallback when no accruals exist (e.g. accrue was lost) — booking.productId. */
  finProductId?: string | null;
  partyId?: string | null;
  note?: string | null;
  actor: Actor;
  /** Only retry an existing draft/stamp a submitted entry; never create an issue
   *  or release (a bare status write confirmed no consumption). */
  resumeOnly?: boolean;
  /** All or nothing: a shortage may leave a `stockWarning`, any other `StockError` is thrown. */
  refuse?: boolean;
}

/**
 * Completion path — a small idempotent state machine:
 *   no entry yet   → create draft issue (source-stamped) from lines/accruals
 *   a new booking issue is short → post what is left, flag the rest, never retry it
 *   entry is draft → (re)try submitEntry; negative_stock → return stockWarning
 *   entry submitted→ stamp actuals from its ledger rows onto the open accruals
 * Accrued items missing from the final issue are released (superseded); items
 * issued but never accrued simply have no accrual row (ledger is the truth).
 */
export function realizeAccruals(ctx: CoreCtx, input: RealizeInput): Promise<RealizeResult> {
  return withOrgCore(ctx, async (tx) =>
    realizeAccrualsInTx(tx, ctx, await lockStockWrite(tx, ctx), input),
  );
}

/**
 * Same-transaction realize: every source / open-accrual / draft / submitted lookup is re-read after
 * the gate pair inside the passed transaction, so concurrent completion retries serialize and
 * converge on ONE entry. A domain refusal (negative stock, duplicate source) is thrown before any
 * write, so the established draft + warning outcome still commits.
 */
export async function realizeAccrualsInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  input: RealizeInput,
): Promise<RealizeResult> {
  const openQuery = tx
    .select()
    .from(stkAccruals)
    .where(
      and(
        eq(stkAccruals.orgId, ctx.tenantId),
        eq(stkAccruals.source, input.source),
        eq(stkAccruals.sourceId, input.sourceId),
        eq(stkAccruals.status, 'open'),
      ),
    );
  const checkpointsOn = input.source === 'booking' && stockCheckpointsEnabled(ctx.tenantId);
  const open = await (checkpointsOn
    ? openQuery.orderBy(desc(stkAccruals.createdAt), asc(stkAccruals.id))
    : openQuery);

  let entry = await findEntryBySourceInTx(tx, ctx, input.source, input.sourceId);
  // Spec 133: the supplies left with the sale that charges this appointment →
  // whatever the dialog sends, issue nothing (a submitted own movement stands).
  if (input.source === 'booking' && entry?.status !== 'submitted') {
    const issuedAtSale = await liveSaleMarkInTx(tx, ctx.tenantId, input.sourceId);
    if (issuedAtSale) {
      if (open.length) await releaseAccrualsInTx(tx, ctx, input.source, input.sourceId);
      return { entry: null, realized: 0, stockWarning: null, issuedAtSale };
    }
  }
  const { shortage: flagged, cancelled } =
    input.source === 'booking'
      ? await readBookingStockMarksInTx(tx, ctx.tenantId, input.sourceId)
      : { shortage: null, cancelled: null };
  // Nothing was left at the completion, or its entry was cancelled since: nothing leaves for it now.
  if (!entry && (flagged || cancelled)) {
    if (open.length) await releaseAccrualsInTx(tx, ctx, input.source, input.sourceId);
    return { entry: null, realized: 0, stockWarning: shortageWarning(flagged) };
  }
  if (!entry && input.resumeOnly) return { entry: null, realized: 0, stockWarning: null };
  // explicit [] = "confirmed nothing used": release, book nothing (null = realize as-is)
  if (!entry && Array.isArray(input.lines) && input.lines.length === 0) {
    await releaseAccrualsInTx(tx, ctx, input.source, input.sourceId);
    return { entry: null, realized: 0, stockWarning: null };
  }
  /** Only for the issue made here: an older draft posts in full or stays. */
  let issueAnew: ((rest: CreateIssueFromInvoiceLine[]) => Promise<StkEntry>) | null = null;
  let requestedLines: CreateIssueFromInvoiceLine[] = [];
  let issueWarehouse = '';
  let shortage: BookingShortage | null = flagged;
  if (!entry) {
    const lines: CreateIssueFromInvoiceLine[] = input.lines?.length
      ? input.lines
      : open.map((a) => ({
          itemId: a.itemId,
          qty: Number(a.qty),
          qtyConsumption: Number(a.qtyConsumption),
        }));
    if (!lines.length) return { entry: null, realized: 0, stockWarning: null };
    const finProductId = input.finProductId ?? open[0]?.finProductId ?? null;
    if (!finProductId) return { entry: null, realized: 0, stockWarning: null };
    const warehouseId =
      input.warehouseId ?? open[0]?.warehouseId ?? (await defaultWarehouseInTx(tx, ctx.tenantId));
    if (!warehouseId) throw new StockError('no warehouse configured', 'no_warehouse');
    const issue = (issueLines: CreateIssueFromInvoiceLine[]) =>
      createServiceIssueInTx(tx, ctx, guard, {
        finProductId,
        quantity: 1,
        warehouseId,
        partyId: input.partyId ?? null,
        note: input.note ?? null,
        lines: issueLines,
        actor: input.actor,
        source: input.source,
        sourceId: input.sourceId,
      });
    if (input.source === 'booking') {
      issueAnew = issue;
      requestedLines = lines;
      issueWarehouse = warehouseId;
    }
    try {
      entry = await issue(lines);
    } catch (e) {
      if (e instanceof StockError && !input.refuse) {
        // Race (duplicate_source) or stale product — degrade like the submit
        // path; a retry re-enters via findEntryBySource and heals.
        return { entry: null, realized: 0, stockWarning: { code: e.code, message: e.message } };
      }
      throw e;
    }
  }

  if (entry.status === 'draft') {
    // ponytail: a draft left by an earlier failed attempt posts as-is; retry
    // lines don't rewrite it (adjust the draft in Stock → Entries if needed).
    const submit = async (draft: StkEntry) =>
      (
        await submitEntryInTx(tx, ctx, guard, draft.id, input.actor, {
          expectedCheckpointItems: input.expectedCheckpointItems,
        })
      ).entry;
    let refused: StockError | null = null;
    try {
      entry = await submit(entry);
    } catch (e) {
      if (!(e instanceof StockError) || (input.refuse && e.code !== 'negative_stock')) throw e;
      refused = e;
    }
    if (refused && issueAnew && refused.code === 'negative_stock') {
      const covered = await coverShortLinesInTx(
        tx,
        ctx.tenantId,
        requestedLines,
        issueWarehouse,
        await countedItemsInTx(tx, ctx.tenantId, input.sourceId, requestedLines, issueWarehouse),
      );
      if (!covered.shortfalls.length) throw refused;
      // The refusal came before any ledger write, so the full draft is simply replaced. A failure
      // from here on is thrown: the flag may only say what really left.
      await deleteDraftEntryInTx(tx, ctx, guard, entry.id);
      const rest = covered.lines.length ? await submit(await issueAnew(covered.lines)) : null;
      shortage = await flagBookingShortageInTx(
        tx,
        ctx.tenantId,
        input.sourceId,
        covered.shortfalls,
      );
      if (!rest) {
        await releaseAccrualsInTx(tx, ctx, input.source, input.sourceId);
        return { entry: null, realized: 0, stockWarning: shortageWarning(shortage) };
      }
      entry = rest;
    } else if (refused) {
      const items =
        refused.code === 'negative_stock' && input.source === 'booking'
          ? await draftShortageInTx(tx, ctx.tenantId, input.sourceId, entry.id)
          : [];
      return {
        entry,
        realized: 0,
        stockWarning: {
          code: refused.code,
          message: items.length ? shortageMessage(items) : refused.message,
          draftEntryId: entry.id,
          detail: refused.details,
          ...(items.length ? { items } : {}),
          draft: true,
        },
      };
    }
  }

  const entryId = entry.id;
  if (checkpointsOn)
    return {
      entry,
      realized: await settleCheckpointBookingAccruals(tx, ctx.tenantId, input.sourceId, entryId),
      stockWarning: shortageWarning(shortage),
    };
  const realized = await (async () => {
    const ledger = await operationalIssueValues(tx, ctx.tenantId, entryId);
    const totals = totalOperationalIssue(ledger, (leg) => leg.itemId);
    let n = 0;
    for (const a of open) {
      const used = totals.get(a.itemId);
      if (used) {
        await tx
          .update(stkAccruals)
          .set({
            status: 'realized',
            realizedEntryId: entryId,
            ...used,
            realizedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(and(eq(stkAccruals.id, a.id), eq(stkAccruals.status, 'open')));
        n++;
      } else {
        // Accrued but not consumed in the final issue → superseded.
        await tx
          .update(stkAccruals)
          .set({ status: 'released', releasedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(stkAccruals.id, a.id), eq(stkAccruals.status, 'open')));
      }
    }
    return n;
  })();
  return { entry, realized, stockWarning: shortageWarning(shortage) };
}

/** What the person is told: per item what was needed, left, deducted and missing. Null once closed. */
function shortageWarning(shortage: BookingShortage | null): RealizeResult['stockWarning'] {
  if (!shortage || shortage.closedAt) return null;
  const items = publicShortageItems(shortage.items);
  return { code: 'negative_stock', message: shortageMessage(items), items };
}

/** What an older draft that still cannot post is short of; none of it left. */
async function draftShortageInTx(tx: CoreTx, orgId: string, bookingId: string, entryId: string) {
  const lines = (
    await tx
      .select({
        itemId: stkEntryLines.itemId,
        qty: stkEntryLines.qty,
        warehouseId: stkEntryLines.fromWarehouseId,
      })
      .from(stkEntryLines)
      .where(and(eq(stkEntryLines.orgId, orgId), eq(stkEntryLines.entryId, entryId)))
      // The order it posts in.
      .orderBy(asc(stkEntryLines.lineNo))
  ).map((l) => ({ ...l, qty: Number(l.qty) }));
  const short: StockShortfallLine[] = [];
  for (const warehouseId of new Set(lines.map((l) => l.warehouseId))) {
    if (!warehouseId) continue;
    const here = lines.filter((l) => l.warehouseId === warehouseId);
    const counted = await countedItemsInTx(tx, orgId, bookingId, here, warehouseId);
    const missing = await stockShortfallsInTx(tx, orgId, here, warehouseId, true);
    short.push(...missing.filter((s) => !counted.has(s.itemId)));
  }
  return short.length ? publicShortageItems(await shortageItemsInTx(tx, orgId, short)) : [];
}

/** Items a stock count after the appointment already settled: their issue moves nothing. */
async function countedItemsInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  lines: readonly { itemId: string }[],
  warehouseId: string,
): Promise<Set<string>> {
  if (!stockCheckpointsEnabled(orgId)) return new Set();
  const booking = await checkpointBookingFacts(tx, orgId, bookingId);
  if (!booking) return new Set();
  const covered = await checkpointsForBins(
    tx,
    orgId,
    lines.map((l) => binKey(l.itemId, warehouseId)),
    booking.startTime,
  );
  return new Set([...covered.values()].map((c) => c.itemId));
}

export interface AccrualListRow extends StkAccrual {
  itemName: string;
  itemCode: string;
  itemUom: string;
  consumptionUom: string | null;
  unitsPerStockUom: string | null;
  subunitsPerStockUom: string | null;
  diagramEnabled: boolean;
}

/** Accruals joined with item/UOM fields — enough for the ConsumptionGauge. */
export function listAccruals(
  ctx: CoreCtx,
  filters: { status?: string; itemId?: string; source?: string; sourceId?: string } = {},
): Promise<AccrualListRow[]> {
  return withOrgCore(ctx, async (tx) => {
    const conds = [eq(stkAccruals.orgId, ctx.tenantId)];
    if (filters.status) conds.push(eq(stkAccruals.status, filters.status));
    if (filters.itemId) conds.push(eq(stkAccruals.itemId, filters.itemId));
    if (filters.source) conds.push(eq(stkAccruals.source, filters.source));
    if (filters.sourceId) conds.push(eq(stkAccruals.sourceId, filters.sourceId));
    const rows = await tx
      .select({
        accrual: stkAccruals,
        itemName: stkItems.name,
        itemCode: stkItems.code,
        itemUom: stkItems.uom,
        consumptionUom: stkItems.consumptionUom,
        unitsPerStockUom: stkItems.unitsPerStockUom,
        subunitsPerStockUom: stkItems.subunitsPerStockUom,
        diagramEnabled: stkItems.diagramEnabled,
      })
      .from(stkAccruals)
      .innerJoin(stkItems, eq(stkAccruals.itemId, stkItems.id))
      .where(and(...conds))
      .orderBy(desc(stkAccruals.createdAt), asc(stkAccruals.id))
      .limit(1000);
    return rows.map((r) => ({
      ...r.accrual,
      itemName: r.itemName,
      itemCode: r.itemCode,
      itemUom: r.itemUom,
      consumptionUom: r.consumptionUom,
      unitsPerStockUom: r.unitsPerStockUom,
      subunitsPerStockUom: r.subunitsPerStockUom,
      diagramEnabled: r.diagramEnabled,
    }));
  });
}

/** One booking and its actual posting warehouse. Also covers default-only dialog rows. */
export async function previewBookingStockCheckpoints(
  ctx: CoreCtx,
  bookingId: string,
  open: AccrualListRow[],
) {
  if (!stockCheckpointsEnabled(ctx.tenantId)) return null;
  return withOrgCore(ctx, (tx) => bookingStockCheckpointsInTx(tx, ctx.tenantId, bookingId, open));
}

/** `previewBookingStockCheckpoints` inside a caller's transaction (the completion snapshot). */
export async function bookingStockCheckpointsInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  open: ReadonlyArray<{ itemId: string; warehouseId: string }>,
) {
  const booking = await checkpointBookingFacts(tx, orgId, bookingId);
  if (!booking) return null;
  const warehouseId = open[0]?.warehouseId ?? (await defaultWarehouseInTx(tx, orgId));
  if (!warehouseId) return null;
  const defaults = booking.productId
    ? await tx
        .select({ id: stkConsumption.itemId })
        .from(stkConsumption)
        .where(
          and(eq(stkConsumption.orgId, orgId), eq(stkConsumption.finProductId, booking.productId)),
        )
    : [];
  const items = [...open.map((row) => row.itemId), ...defaults.map((row) => row.id)];
  const covered = await checkpointsForBins(
    tx,
    orgId,
    items.map((id) => binKey(id, warehouseId)),
    booking.startTime,
  );
  const timeZone = covered.size ? await stockCheckpointTimeZone(tx, orgId) : null;
  return Object.fromEntries(
    [...covered.values()].map((row) => [
      row.itemId,
      {
        countId: row.countId,
        humanId: row.humanId,
        countedAt: row.countedAt,
        timeZone,
      },
    ]),
  );
}

/** bin.qty − Σ open-accrual qty for (item, warehouse). */
export async function availableToPromise(
  ctx: CoreCtx,
  itemId: string,
  warehouseId: string,
): Promise<number> {
  return withOrgCore(ctx, async (tx) => {
    const [bin] = await tx
      .select({ qty: stkBins.qty })
      .from(stkBins)
      .where(
        and(
          eq(stkBins.orgId, ctx.tenantId),
          eq(stkBins.itemId, itemId),
          eq(stkBins.warehouseId, warehouseId),
        ),
      );
    const [committed] = await tx
      .select({ total: sql<string>`coalesce(sum(${stkAccruals.qty}), 0)` })
      .from(stkAccruals)
      .where(
        and(
          eq(stkAccruals.orgId, ctx.tenantId),
          eq(stkAccruals.itemId, itemId),
          eq(stkAccruals.warehouseId, warehouseId),
          eq(stkAccruals.status, 'open'),
        ),
      );
    return round4(Number(bin?.qty ?? 0) - Number(committed?.total ?? 0));
  });
}

/** As-posted Σ est_value of open accruals. The operational estimate comparison is explicit. */
export async function committedSpend(
  ctx: CoreCtx,
  filters: { warehouseId?: string } = {},
): Promise<number> {
  return withOrgCore(ctx, async (tx) => {
    const conds = [eq(stkAccruals.orgId, ctx.tenantId), eq(stkAccruals.status, 'open')];
    if (filters.warehouseId) conds.push(eq(stkAccruals.warehouseId, filters.warehouseId));
    const [row] = await tx
      .select({ total: sql<string>`coalesce(sum(${stkAccruals.estValue}), 0)` })
      .from(stkAccruals)
      .where(and(...conds));
    return Number(row?.total ?? 0);
  });
}

export interface AccrualSourceSummary {
  sourceId: string;
  open: number;
  realized: number;
  released: number;
  estValue: number;
  realizedValue: number;
  realizedEntryId: string | null;
}

/** Batch rollup for list pages (one query, no N+1). */
export async function accrualSummaryForSources(
  ctx: CoreCtx,
  source: string,
  sourceIds: string[],
): Promise<AccrualSourceSummary[]> {
  if (!sourceIds.length) return [];
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({
        sourceId: stkAccruals.sourceId,
        status: stkAccruals.status,
        estValue: stkAccruals.estValue,
        realizedValue: stkAccruals.realizedValue,
        realizedEntryId: stkAccruals.realizedEntryId,
      })
      .from(stkAccruals)
      .where(
        and(
          eq(stkAccruals.orgId, ctx.tenantId),
          eq(stkAccruals.source, source),
          inArray(stkAccruals.sourceId, sourceIds),
        ),
      ),
  );
  const bySource = new Map<string, AccrualSourceSummary>();
  for (const r of rows) {
    const s = bySource.get(r.sourceId) ?? {
      sourceId: r.sourceId,
      open: 0,
      realized: 0,
      released: 0,
      estValue: 0,
      realizedValue: 0,
      realizedEntryId: null,
    };
    if (r.status === 'open') s.open++;
    else if (r.status === 'realized') s.realized++;
    else s.released++;
    s.estValue = round4(s.estValue + Number(r.estValue));
    s.realizedValue = round4(s.realizedValue + Number(r.realizedValue ?? 0));
    if (r.realizedEntryId) s.realizedEntryId = r.realizedEntryId;
    bySource.set(r.sourceId, s);
  }
  return [...bySource.values()];
}
