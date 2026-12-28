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
import { consumptionToStockQty, round4 } from './stock.logic';
import type { Actor, CreateIssueFromInvoiceLine } from './stock.service';

export interface StockShortfallLine {
  itemId: string;
  itemName: string;
  itemCode: string;
  requested: number;
  available: number;
  /** What the sale took, set once its stock posted. A stored warning without it
   *  predates partial deduction: nothing of the item left. */
  deducted?: number;
}

/** The items of an issue that the warehouse cannot cover, in stock units. */
export async function stockShortfallsInTx(
  tx: CoreTx,
  orgId: string,
  issueLines: CreateIssueFromInvoiceLine[],
  warehouseId: string,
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
    })
    .from(stkItems)
    .where(and(eq(stkItems.orgId, orgId), inArray(stkItems.id, itemIds)));
  const availableByItem = new Map(bins.map((b) => [b.itemId, Number(b.qty)]));
  const itemById = new Map(items.map((i) => [i.id, i]));
  // One item can arrive on two lines (stock uom and consumption uom): they share its stock.
  const requestedByItem = new Map<string, number>();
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
    requestedByItem.set(l.itemId, round4((requestedByItem.get(l.itemId) ?? 0) + requested));
  }
  const shortfalls: StockShortfallLine[] = [];
  for (const [itemId, requested] of requestedByItem) {
    const available = availableByItem.get(itemId) ?? 0;
    const item = itemById.get(itemId);
    if (requested > available) {
      shortfalls.push({
        itemId,
        itemName: item?.name ?? itemId,
        itemCode: item?.code ?? '',
        requested,
        available,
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
  /** Items a stock count already settled: their issue moves nothing, so they are never short. */
  counted: ReadonlySet<string> = new Set(),
): Promise<{
  lines: CreateIssueFromInvoiceLine[];
  shortfalls: (StockShortfallLine & { deducted: number })[];
}> {
  const shortfalls = (await stockShortfallsInTx(tx, orgId, lines, warehouseId))
    .filter((s) => !counted.has(s.itemId))
    .map((s) => ({
      ...s,
      // Rounded DOWN to the stock precision: rounding up would go below zero.
      deducted: Math.max(0, Math.floor(s.available * 10000 + 1e-6) / 10000),
    }));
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
 * What a completed appointment is missing, on `sched_bookings.metadata.stockShortage`. Everyone who
 * reads the appointment reads this, so it holds quantities only: no code, cost or movement.
 */
export interface BookingShortage {
  items: BookingShortageItem[];
  /** A person closed it. It stays on record, so no repeat can deduct the rest later. */
  closedAt?: string;
  closedBy?: string | null;
}
export interface BookingShortageItem {
  itemId: string;
  itemName: string;
  /** Stock units; `perStockUnit` turns them into `unit`, the unit the service is measured in. */
  requested: number;
  available: number;
  deducted: number;
  unit: string;
  perStockUnit: number;
}

function shortageOf(metadata: unknown): BookingShortage | null {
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

export async function readBookingShortageInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
): Promise<BookingShortage | null> {
  const [row] = await tx
    .select({ metadata: schedBookings.metadata })
    .from(schedBookings)
    .where(bookingRow(orgId, bookingId));
  return shortageOf(row?.metadata);
}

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

export async function flagBookingShortageInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  shortfalls: readonly (StockShortfallLine & { deducted: number })[],
): Promise<BookingShortage> {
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
  const shortage: BookingShortage = {
    items: shortfalls.map(({ itemCode: _code, ...s }) => {
      const item = units.get(s.itemId);
      return {
        ...s,
        unit: item?.consumptionUom ?? item?.uom ?? '',
        perStockUnit: Number(item?.perStockUnit) || 1,
      };
    }),
  };
  await writeShortageInTx(tx, orgId, bookingId, shortage);
  return shortage;
}

/** The completion was undone or its stock issue cancelled: nothing is missing any more. */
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
          old: shortage.items
            .map((i) => `${i.itemName}: ${round4(i.requested - i.deducted)}`)
            .join('; '),
          new: 'closed',
        },
      ],
      actor: input.actor,
    });
    return true;
  });
}
