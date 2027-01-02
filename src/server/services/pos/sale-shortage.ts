/**
 * What a short sale is still missing, as its visits take it (owner, 1 Jan 2027: a visit clears only
 * its own units from the sale's warning, and undoing it brings them back).
 *
 * Runs with the stock movement of an appointment, under the stock gate. Like `sale-appointments` it
 * lives on the schema, so Inventory needs no Till service.
 */
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { CoreTx } from '$server/db/with-org-core';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { stkLedger } from '$server/db/pg-schema/stock';
import { plainQty, type StockShortfallLine } from '../stock-shortage';
import { settleStockWorkInTx } from '../stock-work-intents.service';

/** Half of the last decimal a stock quantity keeps. */
const EPS = 0.00005;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

interface ShortWarning {
  code: string;
  message: string;
  entryId?: string;
  items?: StockShortfallLine[];
}
/** On `sched_bookings.metadata.saleShortageCleared`: what one movement took off a sale's warning. */
interface Cleared {
  entryId: string;
  ticketId: string;
  /** The item as it was, to put it back once the warning no longer names it. */
  items: { lineId: string; qty: number; item: StockShortfallLine }[];
}

export const saleShortageMessage = (items: readonly StockShortfallLine[]) =>
  `sold below available stock: ${items
    .map(
      ({ deducted = 0, ...s }) =>
        `${s.itemName} (${s.itemCode}): sold ${s.requested}, deducted ${deducted}, missing ${plainQty(s.requested - deducted)}`,
    )
    .join('; ')}`;

const clearedOf = (metadata: unknown): Cleared[] =>
  (metadata as { saleShortageCleared?: Cleared[] } | null)?.saleShortageCleared ?? [];

const bookingRow = (orgId: string, bookingId: string) =>
  and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, bookingId));

async function writeCleared(tx: CoreTx, orgId: string, bookingId: string, cleared: Cleared[]) {
  const rest = sql`coalesce(${schedBookings.metadata}, '{}'::jsonb) - 'saleShortageCleared'`;
  await tx
    .update(schedBookings)
    .set({
      metadata: cleared.length
        ? sql`(${rest}) || ${JSON.stringify({ saleShortageCleared: cleared })}::jsonb`
        : rest,
    })
    .where(bookingRow(orgId, bookingId));
}

async function lockSale(tx: CoreTx, orgId: string, ticketId: string) {
  const [sale] = await tx
    .select({
      status: posTickets.status,
      stockEntryId: posTickets.stockEntryId,
      warning: posTickets.stockWarning,
    })
    .from(posTickets)
    .where(and(eq(posTickets.orgId, orgId), eq(posTickets.id, ticketId)))
    .for('update');
  return sale && { ...sale, warning: sale.warning as ShortWarning | null };
}

/** The warning with these items, or none; the sale's stock work is open exactly while it has one. */
async function writeWarning(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  ticketId: string,
  entryId: string | undefined,
  items: StockShortfallLine[],
) {
  const stockWarning: ShortWarning | null = items.length
    ? {
        code: 'negative_stock',
        message: saleShortageMessage(items),
        items,
        ...(entryId ? { entryId } : {}),
      }
    : null;
  await tx
    .update(posTickets)
    .set({ stockWarning })
    .where(and(eq(posTickets.orgId, ctx.tenantId), eq(posTickets.id, ticketId)));
  await settleStockWorkInTx(
    tx,
    ctx,
    'pos',
    ticketId,
    stockWarning ? 'blocked' : 'settled',
    stockWarning?.code ?? null,
  );
}

/** The appointment's movement `entryId` was posted: what it took of its sale line's missing units
 *  is missing no more. */
export async function clearSaleShortageInTx(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  bookingId: string,
  entryId: string,
): Promise<void> {
  if (!UUID.test(bookingId)) return;
  const orgId = ctx.tenantId;
  const [booking] = await tx
    .select({ productId: schedBookings.productId, metadata: schedBookings.metadata })
    .from(schedBookings)
    .where(bookingRow(orgId, bookingId));
  if (!booking?.productId) return;
  const followed = (booking.metadata as { followUpOf?: { lineId?: unknown } } | null)?.followUpOf
    ?.lineId;
  const sold = await tx
    .select({
      lineId: posTicketLines.id,
      bookingId: posTicketLines.bookingId,
      ticketId: posTickets.id,
      warning: posTickets.stockWarning,
    })
    .from(posTicketLines)
    .innerJoin(
      posTickets,
      and(eq(posTickets.id, posTicketLines.ticketId), eq(posTickets.orgId, orgId)),
    )
    .where(
      and(
        eq(posTicketLines.orgId, orgId),
        eq(posTicketLines.kind, 'service'),
        eq(posTicketLines.finProductId, booking.productId),
        isNull(posTicketLines.planId),
        eq(posTickets.status, 'submitted'),
        or(
          eq(posTicketLines.bookingId, bookingId),
          typeof followed === 'string' && UUID.test(followed)
            ? eq(posTicketLines.id, followed)
            : undefined,
        ),
      ),
    );
  const charging = sold.filter((s) => s.bookingId === bookingId);
  const lines = (charging.length ? charging : sold).filter((s) => s.warning);
  if (!lines.length) return;

  const taken = new Map(
    (
      await tx
        .select({
          itemId: stkLedger.itemId,
          qty: sql<number>`(-sum(${stkLedger.qtyDelta}))::float8`,
        })
        .from(stkLedger)
        .where(and(eq(stkLedger.orgId, orgId), eq(stkLedger.entryId, entryId)))
        .groupBy(stkLedger.itemId)
    ).map((l) => [l.itemId, Number(l.qty)]),
  );
  const cleared: Cleared[] = [];
  for (const ticketId of [...new Set(lines.map((l) => l.ticketId))].sort()) {
    const sale = await lockSale(tx, orgId, ticketId);
    // Any other refusal keeps the sale's own entry waiting: its units are still to come.
    if (sale?.warning?.code !== 'negative_stock' || !sale.warning.items?.length) continue;
    const own = lines.filter((l) => l.ticketId === ticketId);
    // A short sale from before the split per line: certain only when it sold nothing else.
    const [only, second] = sale.warning.items.every((i) => i.lines)
      ? []
      : await tx
          .select({ id: posTicketLines.id })
          .from(posTicketLines)
          .where(and(eq(posTicketLines.orgId, orgId), eq(posTicketLines.ticketId, ticketId)))
          .limit(2);
    const change: Cleared = { entryId, ticketId, items: [] };
    const items = sale.warning.items.map((before) => {
      let item = before;
      if (!item.lines && only && !second)
        item = {
          ...item,
          lines: { [only.id]: { needed: item.requested, deducted: item.deducted ?? 0 } },
        };
      for (const { lineId } of own) {
        const line = item.lines?.[lineId];
        if (!line) continue;
        const room = line.needed - line.deducted - (line.cleared ?? 0);
        const qty = plainQty(Math.min(taken.get(item.itemId) ?? 0, room));
        if (qty < EPS) continue;
        change.items.push({ lineId, qty, item });
        taken.set(item.itemId, taken.get(item.itemId)! - qty);
        item = {
          ...item,
          deducted: plainQty((item.deducted ?? 0) + qty),
          lines: {
            ...item.lines,
            [lineId]: { ...line, cleared: plainQty((line.cleared ?? 0) + qty) },
          },
        };
      }
      return item;
    });
    if (!change.items.length) continue;
    cleared.push(change);
    await writeWarning(
      tx,
      ctx,
      ticketId,
      // Without a movement the sale shows no deducted quantity; this one is a movement.
      sale.warning.entryId ?? entryId,
      items.filter((i) => i.requested - (i.deducted ?? 0) >= EPS),
    );
  }
  if (cleared.length)
    await writeCleared(tx, orgId, bookingId, [...clearedOf(booking.metadata), ...cleared]);
}

/** That movement was reversed: exactly the units it had cleared are missing on the sale again. */
export async function restoreSaleShortageInTx(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  bookingId: string,
  entryId: string,
): Promise<void> {
  if (!UUID.test(bookingId)) return;
  const orgId = ctx.tenantId;
  const [booking] = await tx
    .select({ metadata: schedBookings.metadata })
    .from(schedBookings)
    .where(bookingRow(orgId, bookingId));
  const all = clearedOf(booking?.metadata);
  const mine = all.filter((c) => c.entryId === entryId);
  if (!mine.length) return;
  for (const { ticketId, items: changes } of mine) {
    const sale = await lockSale(tx, orgId, ticketId);
    if (!sale || sale.status !== 'submitted') continue; // a void sale misses nothing
    if (sale.warning && sale.warning.code !== 'negative_stock') continue;
    const items = [...(sale.warning?.items ?? [])];
    for (const { lineId, qty, item: was } of changes) {
      let at = items.findIndex((i) => i.itemId === was.itemId);
      // Gone from the warning: every line had got all it needed.
      if (at < 0)
        at =
          items.push({
            ...was,
            deducted: was.requested,
            lines: Object.fromEntries(
              Object.entries(was.lines ?? {}).map(([id, l]) => [
                id,
                { ...l, cleared: plainQty(l.needed - l.deducted) },
              ]),
            ),
          }) - 1;
      const item = items[at]!;
      const line = item.lines?.[lineId] ?? { needed: 0, deducted: 0 };
      // The sale was posted again since for its own part only: it asked for less, so ask for more.
      const again = (line.cleared ?? 0) < qty - EPS;
      items[at] = {
        ...item,
        requested: plainQty(item.requested + (again ? qty : 0)),
        deducted: plainQty((item.deducted ?? 0) - (again ? 0 : qty)),
        lines: {
          ...item.lines,
          [lineId]: again
            ? { ...line, needed: plainQty(line.needed + qty) }
            : { ...line, cleared: plainQty(line.cleared! - qty) },
        },
      };
    }
    await writeWarning(
      tx,
      ctx,
      ticketId,
      sale.warning?.entryId ?? sale.stockEntryId ?? undefined,
      items,
    );
  }
  await writeCleared(
    tx,
    orgId,
    bookingId,
    all.filter((c) => c.entryId !== entryId),
  );
}
