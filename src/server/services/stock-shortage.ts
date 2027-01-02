/**
 * The one rule for an issue that is short of stock (a forced sale and a completed service):
 * what is on the shelf leaves, never below zero, and the rest is flagged where people see it.
 * Schema only, like `pos/sale-appointments`: the stock service itself imports it.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { stkBins, stkItems } from '$server/db/pg-schema/stock';
import { recordAuditInTx } from './activity.service';
import { issuedAtSaleOf } from './pos/sale-appointments';
import { stockDecimal, type StockDecimal } from './stock-exact-decimal';
import { consumptionToStockQty, linesGoNegative, round4 } from './stock.logic';
import type { Actor, CreateIssueFromInvoiceLine } from './stock.service';

export interface StockShortfallLine {
  itemId: string;
  itemName: string;
  itemCode: string;
  requested: number;
  /** What can leave: cut to 4 places, never below 0. */
  available: number;
  /** What the sale took, and its visits since. A stored warning without it
   *  predates partial deduction: nothing of the item left. */
  deducted?: number;
  /** Per sale line that asked for the item at the sale: what it got then, and what its visits took
   *  since (`cleared`, see `pos/sale-shortage`). Absent on sales from before this split. */
  lines?: Record<string, { needed: number; deducted: number; cleared?: number }>;
}

/** Without float noise (3 - 1.9999), and without rounding a small amount to 0. */
export const plainQty = (n: number) => Math.round(n * 1e10) / 1e10 || n;

/** A posted line's quantity as the decimal it is stored as (`String(1e-7)` is not one). */
function lineDecimal(n: number): StockDecimal {
  const [digits, zeros] = String(n).split('e-'); // 1e-7
  const decimal = stockDecimal(digits!);
  return zeros ? decimal.times(stockDecimal(`0.${'1'.padStart(Number(zeros), '0')}`)) : decimal;
}

/** What can leave: a bin's own digits cut to 4 places. Rounding up would go below zero. */
const wholePart = (bin: string) => Math.max(0, Number(bin.replace(/(\.\d{4})\d+$/, '$1')));

/**
 * The items of an issue that the warehouse cannot cover, in stock units. A sale asks first for any
 * amount above the balance; `asPosted` (a treatment) names only what the posting would refuse:
 * float noise is accepted, except where the cost is corrected and the balance exact.
 */
export async function stockShortfallsInTx(
  tx: CoreTx,
  orgId: string,
  issueLines: CreateIssueFromInvoiceLine[],
  warehouseId: string,
  asPosted = false,
): Promise<StockShortfallLine[]> {
  if (!issueLines.length) return [];
  const itemIds = [...new Set(issueLines.map((l) => l.itemId))];
  const bins = await tx
    .select({ itemId: stkBins.itemId, qty: stkBins.qty })
    .from(stkBins)
    .where(
      and(
        eq(stkBins.orgId, orgId),
        eq(stkBins.warehouseId, warehouseId),
        inArray(stkBins.itemId, itemIds),
      ),
    );
  const items = await tx
    .select({
      id: stkItems.id,
      name: stkItems.name,
      code: stkItems.code,
      unitsPerStockUom: stkItems.unitsPerStockUom,
      costManaged: sql<boolean>`exists (select from stk_cost_active_items c where c.org_id=${orgId} and c.item_id=${stkItems.id})`,
    })
    .from(stkItems)
    .where(and(eq(stkItems.orgId, orgId), inArray(stkItems.id, itemIds)));
  const binByItem = new Map(bins.map((b) => [b.itemId, String(b.qty)]));
  const itemById = new Map(items.map((i) => [i.id, i]));
  // One item can arrive on two lines (stock uom and consumption uom): they share its stock.
  const requestedByItem = new Map<string, { exact: StockDecimal; lines: number[] }>();
  for (const l of issueLines) {
    const item = itemById.get(l.itemId);
    // Bins are kept in STOCK uom; a recipe line arrives in CONSUMPTION uom
    // (5 ml of a 500 ml box), so convert before comparing — same conversion
    // createSourcedIssue applies when it posts.
    const requested =
      l.qtyConsumption != null
        ? round4(
            consumptionToStockQty(
              {
                unitsPerStockUom:
                  item?.unitsPerStockUom == null ? null : Number(item.unitsPerStockUom),
              },
              l.qtyConsumption,
            ),
          )
        : l.qty;
    const before = requestedByItem.get(l.itemId);
    const exact = lineDecimal(requested);
    requestedByItem.set(l.itemId, {
      exact: before ? before.exact.plus(exact) : exact,
      lines: [...(before?.lines ?? []), requested],
    });
  }
  const shortfalls: StockShortfallLine[] = [];
  for (const [itemId, { exact, lines }] of requestedByItem) {
    const bin = binByItem.get(itemId) ?? '0';
    const item = itemById.get(itemId);
    const requested = Number(exact.toString());
    const short =
      asPosted && !item?.costManaged
        ? linesGoNegative(Number(bin), lines)
        : exact.compare(stockDecimal(bin)) > 0;
    if (short) {
      shortfalls.push({
        itemId,
        itemName: item?.name ?? itemId,
        itemCode: item?.code ?? '',
        requested,
        available: wholePart(bin),
      });
    }
  }
  return shortfalls;
}

/** `lines` cut to what the warehouse holds, and what each short item is missing. */
export async function coverShortLinesInTx(
  tx: CoreTx,
  orgId: string,
  lines: CreateIssueFromInvoiceLine[],
  warehouseId: string,
  /** For a treatment: items a stock count already settled. Their issue moves nothing, so they are
   *  never short. */
  counted?: ReadonlySet<string>,
): Promise<{
  lines: CreateIssueFromInvoiceLine[];
  shortfalls: (StockShortfallLine & { deducted: number })[];
}> {
  const shortfalls = (await stockShortfallsInTx(tx, orgId, lines, warehouseId, Boolean(counted)))
    .filter((s) => !counted?.has(s.itemId))
    .map((s) => ({ ...s, deducted: s.available }));
  const short = new Set(shortfalls.map((s) => s.itemId));
  return {
    lines: [
      ...lines.filter((l) => !short.has(l.itemId)),
      ...shortfalls
        .filter((s) => s.deducted > 0)
        .map((s) => ({ itemId: s.itemId, qty: s.deducted })),
    ],
    shortfalls,
  };
}

/**
 * What a completed appointment is missing, on `sched_bookings.metadata.stockShortage`. People
 * read it as `ShortageItem`s; the item id is only for the server (`publicShortageItems`).
 */
export interface BookingShortage {
  /** `returned`: of `missing`, what a voided sale had taken and gave back. */
  items: (ShortageItem & { itemId: string; returned?: number })[];
  /** A person closed it. It stays on record, so no repeat can deduct the rest later. */
  closedAt?: string;
  closedBy?: string | null;
}
/** What anyone who completes or reads the appointment may see, in the unit staff use (mL). */
export interface ShortageItem {
  itemName: string;
  unit: string;
  needed: number;
  left: number;
  deducted: number;
  missing: number;
}

export const publicShortageItems = (items: BookingShortage['items']): ShortageItem[] =>
  items.map(({ itemId: _id, returned: _returned, ...item }) => item);

/** "Vial: needs 3 mL, 2 mL left. 2 mL deducted, 1 mL missing." */
export const shortageMessage = (items: readonly ShortageItem[]) =>
  items
    .map(
      ({ itemName, unit, ...q }) =>
        `${itemName}: needs ${q.needed} ${unit}, ${q.left} ${unit} left. ${q.deducted} ${unit} deducted, ${q.missing} ${unit} missing.`,
    )
    .join(' ');

export interface BookingStockWarning {
  code: string;
  message: string;
  draftEntryId?: string;
  detail?: Record<string, unknown>;
  items?: ShortageItem[];
  draft?: true;
}

/** A stock warning for this caller: without stock access, the quantities of a shortage or nothing. */
export function stockWarningFor<T extends BookingStockWarning>(
  warning: T | null | undefined,
  stockView: boolean,
): T | Pick<T, 'message' | 'items' | 'draft'> | null {
  if (!warning || stockView) return warning ?? null;
  const { message, items, draft } = warning;
  return items ? { message, items, ...(draft ? { draft } : {}) } : null;
}

/**
 * On `sched_bookings.metadata.stockIssueCancelled`: someone cancelled the stock entry of a completed
 * appointment. Completing it again deducts nothing; only undoing the completion clears this.
 */
interface CancelledIssue {
  entryId: string;
  /** Items of which nothing had left: they reserve again with the rest. */
  untaken: string[];
}

/** An appointment as it may leave the server: `metadata` without the server's own stock marks. */
export function withoutStockMarks<T extends { metadata: unknown }>(booking: T): T {
  const {
    stockShortage: _shortage,
    stockIssueCancelled: _cancelled,
    issuedInPartAtSale: _part,
    saleShortageCleared: _cleared,
    ...metadata
  } = (booking.metadata ?? {}) as Record<string, unknown>;
  return { ...booking, metadata: booking.metadata && metadata };
}

export function shortageOf(metadata: unknown): BookingShortage | null {
  const s = (metadata as { stockShortage?: BookingShortage } | null)?.stockShortage;
  return Array.isArray(s?.items) && s.items.length ? s : null;
}

/** The shortage a person still has to look at. A sale that carries the supplies settles it. */
export function openShortageOf(metadata: unknown): BookingShortage | null {
  const s = shortageOf(metadata);
  return s && !s.closedAt && !issuedAtSaleOf(metadata) ? s : null;
}

const bookingRow = (orgId: string, bookingId: string) =>
  and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, bookingId));

/** What the server recorded about the stock of this appointment's completion. */
export async function readBookingStockMarksInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
): Promise<{ shortage: BookingShortage | null; cancelled: CancelledIssue | null }> {
  const [row] = await tx
    .select({ metadata: schedBookings.metadata })
    .from(schedBookings)
    .where(bookingRow(orgId, bookingId));
  const { stockIssueCancelled } = (row?.metadata ?? {}) as { stockIssueCancelled?: CancelledIssue };
  return { shortage: shortageOf(row?.metadata), cancelled: stockIssueCancelled ?? null };
}

/** Items of the shortage of which nothing left. */
export const untakenItems = (shortage: BookingShortage | null) =>
  (shortage?.items ?? []).filter((i) => !i.deducted).map((i) => i.itemId);

async function writeShortageInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  stockShortage: BookingShortage,
): Promise<void> {
  await tx
    .update(schedBookings)
    .set({
      metadata: sql`coalesce(${schedBookings.metadata}, '{}'::jsonb) || ${JSON.stringify({ stockShortage })}::jsonb`,
    })
    .where(bookingRow(orgId, bookingId));
}

/** Shortfalls (stock units) in the unit staff use. `deducted` is absent when nothing was posted. */
export async function shortageItemsInTx(
  tx: CoreTx,
  orgId: string,
  shortfalls: readonly StockShortfallLine[],
): Promise<BookingShortage['items']> {
  const units = new Map(
    (
      await tx
        .select({
          id: stkItems.id,
          uom: stkItems.uom,
          consumptionUom: stkItems.consumptionUom,
          perStockUnit: stkItems.unitsPerStockUom,
        })
        .from(stkItems)
        .where(
          and(
            eq(stkItems.orgId, orgId),
            inArray(
              stkItems.id,
              shortfalls.map((s) => s.itemId),
            ),
          ),
        )
    ).map((i) => [i.id, i]),
  );
  return shortfalls.map(({ itemId, itemName, requested, available, deducted = 0 }) => {
    const item = units.get(itemId);
    const inUnit = (stock: number) => plainQty(stock * (Number(item?.perStockUnit) || 1));
    return {
      itemId,
      itemName,
      unit: item?.consumptionUom ?? item?.uom ?? '',
      needed: inUnit(requested),
      left: inUnit(available),
      deducted: inUnit(deducted),
      missing: inUnit(requested - deducted),
    };
  });
}

export async function flagBookingShortageInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  shortfalls: readonly (StockShortfallLine & { deducted: number })[],
): Promise<BookingShortage> {
  const shortage = { items: await shortageItemsInTx(tx, orgId, shortfalls) };
  await writeShortageInTx(tx, orgId, bookingId, shortage);
  return shortage;
}

/**
 * The sale that had carried part of a COMPLETED appointment's supplies was voided, so that part is
 * back on the shelf although the service used it: it joins what the appointment is missing.
 */
export async function addBookingShortageInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  returned: readonly { itemId: string; qty: number }[],
): Promise<void> {
  const names = await tx
    .select({ id: stkItems.id, name: stkItems.name })
    .from(stkItems)
    .where(
      and(
        eq(stkItems.orgId, orgId),
        inArray(
          stkItems.id,
          returned.map((r) => r.itemId),
        ),
      ),
    );
  const added = await shortageItemsInTx(
    tx,
    orgId,
    returned.map((r) => ({
      itemId: r.itemId,
      itemName: names.find((n) => n.id === r.itemId)?.name ?? r.itemId,
      itemCode: '',
      requested: r.qty,
      available: 0,
    })),
  );
  const { shortage } = await readBookingStockMarksInTx(tx, orgId, bookingId);
  // A closed shortage was settled by a person; only what came back since is open.
  const open = shortage && !shortage.closedAt ? shortage.items : [];
  const items = [
    ...open.map((i) => {
      const more = added.find((a) => a.itemId === i.itemId)?.missing;
      if (!more) return i;
      return {
        ...i,
        needed: plainQty(i.needed + more),
        missing: plainQty(i.missing + more),
        returned: plainQty((i.returned ?? 0) + more),
      };
    }),
    ...added
      .filter((a) => !open.some((i) => i.itemId === a.itemId))
      .map((a) => ({ ...a, returned: a.missing })),
  ];
  if (items.length) await writeShortageInTx(tx, orgId, bookingId, { items });
}

export async function clearBookingShortageInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
): Promise<void> {
  await tx
    .update(schedBookings)
    .set({ metadata: sql`${schedBookings.metadata} - 'stockShortage'` })
    .where(and(bookingRow(orgId, bookingId), sql`${schedBookings.metadata} ? 'stockShortage'`));
}

/** The completion was undone, or issued again on purpose: a new completion may deduct. */
export async function clearIssueCancelledInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
): Promise<void> {
  await tx
    .update(schedBookings)
    .set({ metadata: sql`${schedBookings.metadata} - 'stockIssueCancelled'` })
    .where(
      and(bookingRow(orgId, bookingId), sql`${schedBookings.metadata} ? 'stockIssueCancelled'`),
    );
}

/** The appointment's stock entry was cancelled: nothing is missing, and nothing leaves again. */
export async function markIssueCancelledInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  entryId: string,
): Promise<void> {
  const { shortage, cancelled } = await readBookingStockMarksInTx(tx, orgId, bookingId);
  const stockIssueCancelled: CancelledIssue = {
    entryId,
    // A corrected entry was cancelled and replaced before: keep what that one had not taken.
    untaken: [...untakenItems(shortage), ...(cancelled?.untaken ?? [])],
  };
  await tx
    .update(schedBookings)
    .set({
      metadata: sql`(coalesce(${schedBookings.metadata}, '{}'::jsonb) - 'stockShortage') || ${JSON.stringify({ stockIssueCancelled })}::jsonb`,
    })
    .where(and(bookingRow(orgId, bookingId), eq(schedBookings.status, 'completed')));
}

/**
 * A person settled the missing quantity (a count, a receipt, an issue by hand). Moves no stock.
 * Closing twice is the same as once; false when the appointment is not short of anything.
 */
export function closeBookingShortage(
  ctx: CoreCtx,
  input: { bookingId: string; actor: Actor },
): Promise<boolean> {
  return withOrgCore(ctx, async (tx) => {
    const orgId = ctx.tenantId;
    const [row] = await tx
      .select({ metadata: schedBookings.metadata })
      .from(schedBookings)
      .where(bookingRow(orgId, input.bookingId))
      .for('update');
    const shortage = shortageOf(row?.metadata);
    if (!shortage) return false;
    if (shortage.closedAt) return true;
    await writeShortageInTx(tx, orgId, input.bookingId, {
      ...shortage,
      closedAt: new Date().toISOString(),
      closedBy: input.actor.id,
    });
    await recordAuditInTx(tx, ctx, {
      refType: 'sched_booking',
      refId: input.bookingId,
      op: 'workflow',
      changes: [
        {
          field: 'stockShortage',
          label: 'Missing stock',
          old: shortage.items.map((i) => `${i.itemName}: ${i.missing} ${i.unit}`.trim()).join('; '),
          new: 'closed',
        },
      ],
      actor: input.actor,
    });
    return true;
  });
}
