/**
 * How many units of its service a sale charged to an appointment, and how much
 * of their supplies another appointment of the same sale already used.
 *
 * Supplies are reserved when the appointment is created (one unit); charging it
 * with quantity 2 does not touch that reservation, so completion derives the
 * number from the live sale each time it is asked. Nothing here is stored.
 *
 * Appointments of one sale line: the one the line charges (`booking_id`) and
 * follow-ups that name it (`metadata.followUpOf.lineId`). A second appointment
 * with neither link cannot be told apart from an unrelated one.
 */
import { and, eq, inArray, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { CoreTx } from '$server/db/with-org-core';
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { stkEntries, stkEntryLines, stkItems } from '$server/db/pg-schema/stock';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { lineIssuedAtSaleInTx } from './pos.service';
import { livePartMarkInTx } from './pos/sale-appointments';
import { planAccrualRows } from './stock-accruals.service';
import { shortageOf } from './stock-shortage';
import { consumptionToStockQty, round4 } from './stock.logic';

export interface SoldUnits {
  units: number;
  /** itemId → consumption quantity already used for this sale: by its other
   *  appointments (posted, waiting in a draft, or missing at the completion), or with the sale. */
  usedElsewhere: Record<string, number>;
}

/** What a service completed earlier in the same visit will take: no movement of it exists yet. */
export type PlannedUse = { bookingId: string; itemId: string; qty: number };

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const followedLine = sql<string | null>`${schedBookings.metadata} -> 'followUpOf' ->> 'lineId'`;

/** Null when no live sale says more than the default single unit. */
async function soldUnitsInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  booking: { id: string; productId: string },
  planned: readonly PlannedUse[],
): Promise<{
  units: number;
  issuedAtSale: boolean;
  used: { itemId: string; qty: number; slack: number }[];
  /** Per item, of `used`: what other appointments took, when this one's sale took a part. */
  byOthers: Map<string, { withSale: number; qty: number; slack: number }>;
} | null> {
  const orgId = ctx.tenantId;
  const [own] = await tx
    .select({ lineId: followedLine })
    .from(schedBookings)
    .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, booking.id)))
    .limit(1);
  const followed = own?.lineId && UUID.test(own.lineId) ? own.lineId : null;
  // Instalments pay a plan and a package session is one unit by definition: both keep the default.
  const countedLine = and(
    eq(posTicketLines.orgId, orgId),
    eq(posTicketLines.kind, 'service'),
    eq(posTicketLines.finProductId, booking.productId),
    isNull(posTicketLines.planId),
    isNull(posTicketLines.redemptionId),
    eq(posTickets.status, 'submitted'),
  );
  const lineTicket = and(eq(posTickets.id, posTicketLines.ticketId), eq(posTickets.orgId, orgId));
  const sold = await tx
    .select({
      line: posTicketLines,
      stockEntryId: posTickets.stockEntryId,
      stockWarning: posTickets.stockWarning,
    })
    .from(posTicketLines)
    .innerJoin(posTickets, lineTicket)
    .where(
      and(
        countedLine,
        or(
          eq(posTicketLines.bookingId, booking.id),
          followed ? eq(posTicketLines.id, followed) : undefined,
        ),
      ),
    );
  const charging = sold.filter((s) => s.line.bookingId === booking.id);
  const lines = charging.length ? charging : sold;
  const units = lines.reduce((n, s) => n + Number(s.line.qty), 0);
  // Its sale was short and issued a part: that part is used, whatever the kind of line.
  const part = await livePartMarkInTx(tx, orgId, booking.id);
  // The sale keeps stock units to four decimals, so its part is exact to half of the last one.
  const withSale = (part?.items ?? []).map((i) => ({
    itemId: i.itemId,
    qty: i.qtyConsumption,
    slack: 0.0001 * (1 + i.qtyConsumption / i.qty),
  }));
  const othersOf = (used: { itemId: string; qty: number; slack: number }[]) =>
    new Map(
      withSale.map((i) => {
        const other = used.find((u) => u.itemId === i.itemId);
        return [
          i.itemId,
          { withSale: i.qty, qty: other?.qty ?? 0, slack: i.slack + (other?.slack ?? 0) },
        ] as const;
      }),
    );
  if (!(units > 0))
    return withSale.length
      ? {
          units: 1,
          issuedAtSale: false,
          used: withSale.map((i) => ({ ...i, slack: 0 })),
          byOthers: othersOf([]),
        }
      : null;

  const others = lines.flatMap((s) => (s.line.bookingId ? [s.line.bookingId] : []));
  const otherAppointments = and(
    eq(schedBookings.orgId, orgId),
    ne(schedBookings.id, booking.id),
    eq(schedBookings.productId, booking.productId),
    or(
      others.length ? inArray(schedBookings.id, others) : undefined,
      and(
        inArray(
          followedLine,
          lines.map((s) => s.line.id),
        ),
        // A follow-up charged by its own line uses that sale, not this one.
        notExists(
          tx
            .select({ id: posTicketLines.id })
            .from(posTicketLines)
            .innerJoin(posTickets, lineTicket)
            .where(and(countedLine, eq(posTicketLines.bookingId, schedBookings.id))),
        ),
      ),
    ),
  );
  const used = await tx
    .select({
      itemId: stkEntryLines.itemId,
      qty: sql<number>`sum(${stkEntryLines.qty} * coalesce(nullif(${stkItems.unitsPerStockUom}, 0), 1))::float8`,
      /** What rounding each stored stock quantity to four decimals can move `qty` by. */
      slack: sql<number>`sum(0.00005 * coalesce(nullif(${stkItems.unitsPerStockUom}, 0), 1))::float8`,
    })
    .from(schedBookings)
    .innerJoin(
      stkEntries,
      and(
        eq(stkEntries.orgId, orgId),
        // A draft waits for stock and posts later (same rule as `findEntryBySourceInTx`).
        ne(stkEntries.status, 'cancelled'),
        sql`${stkEntries.metadata} ->> 'source' = 'booking'`,
        sql`${stkEntries.metadata} ->> 'sourceId' = ${schedBookings.id}::text`,
      ),
    )
    .innerJoin(
      stkEntryLines,
      and(eq(stkEntryLines.entryId, stkEntries.id), eq(stkEntryLines.orgId, orgId)),
    )
    .innerJoin(stkItems, and(eq(stkItems.id, stkEntryLines.itemId), eq(stkItems.orgId, orgId)))
    .where(otherAppointments)
    .groupBy(stkEntryLines.itemId);
  const add = (itemId: string, qty: number, slack: number) => {
    const row = used.find((u) => u.itemId === itemId);
    if (row) {
      row.qty += qty;
      row.slack += slack;
    } else used.push({ itemId, qty, slack });
  };
  // Completed short: only what was left is in the entry above, but the service used all of it.
  const missing = (
    await tx
      .select({ metadata: schedBookings.metadata })
      .from(schedBookings)
      .where(and(otherAppointments, sql`${schedBookings.metadata} ? 'stockShortage'`))
  ).flatMap((b) => shortageOf(b.metadata)?.items ?? []);
  if (missing.length) {
    const items = await tx
      .select({ id: stkItems.id, perStockUnit: stkItems.unitsPerStockUom })
      .from(stkItems)
      .where(
        and(
          eq(stkItems.orgId, orgId),
          inArray(
            stkItems.id,
            missing.map((i) => i.itemId),
          ),
        ),
      );
    for (const i of missing) {
      const perStockUnit = items.find((item) => item.id === i.itemId)?.perStockUnit;
      add(i.itemId, i.missing, 0.00005 * (Number(perStockUnit) || 1));
    }
  }
  if (planned.length) {
    const ids = [...new Set(planned.map((p) => p.bookingId))];
    const sharing = await tx
      .select({ id: schedBookings.id })
      .from(schedBookings)
      .where(and(otherAppointments, inArray(schedBookings.id, ids)));
    for (const { bookingId, itemId, qty } of planned) {
      if (!sharing.some((s) => s.id === bookingId)) continue;
      add(itemId, qty, 0);
    }
  }
  // The charged appointment carries its own mark (spec 133); a follow-up of a bundle does not.
  const atSale = charging.length
    ? []
    : await Promise.all(lines.map((s) => lineIssuedAtSaleInTx(tx, ctx, s, s.line)));
  const issuedAtSale = atSale.some((issue) => issue?.full);
  for (const issue of atSale)
    for (const i of issue?.items ?? []) add(i.itemId, i.qtyConsumption, 0);
  const byOthers = othersOf(used);
  for (const i of withSale) add(i.itemId, i.qty, 0);
  if (units === 1 && !used.length && !issuedAtSale) return null;
  return { units, issuedAtSale, used, byOthers };
}

const same = (a: number, b: number) => Math.abs(a - b) < 0.0001;

/**
 * Rewrites the quantities of a completion's rows (just read, never saved) to
 * recipe × units sold − used elsewhere. A reservation that is neither the
 * one-unit nor the sold-units default was set by a person: it stays. Neither was
 * one that leaves out what a short sale took: other visits may have used that rest.
 */
export async function proposeSoldUnitsInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  booking: { id: string; productId: string | null },
  warehouseId: string | null,
  open: { itemId: string; qty: string; qtyConsumption: string; unitsPerStockUom: string | null }[],
  defaults: { itemId: string; qtyPerUnit: string }[],
  planned: readonly PlannedUse[] = [],
): Promise<SoldUnits | null> {
  if (!booking.productId || !(open.length || defaults.length)) return null;
  const sold = await soldUnitsInTx(
    tx,
    ctx,
    { id: booking.id, productId: booking.productId },
    planned,
  );
  if (!sold) return null;
  const recipe = new Map(
    (
      await planAccrualRows(
        tx,
        ctx.tenantId,
        { source: 'booking', sourceId: booking.id, finProductId: booking.productId, warehouseId },
        false,
      )
    ).map((r) => [r.itemId, Number(r.qtyConsumption)]),
  );
  const { units, issuedAtSale } = sold;
  const usedElsewhere = Object.fromEntries(
    sold.used.map(({ itemId, qty, slack }) => {
      // 10 of a box of 300 is stored as 0.0333 and reads back as 9.99: within that rounding, it was 10.
      const perUnit = recipe.get(itemId);
      const whole = perUnit ? Math.round(qty / perUnit) * perUnit : qty;
      return [
        itemId,
        Math.abs(qty - whole) <= slack ? round4(whole) : Math.round(qty * 1000) / 1000,
      ];
    }),
  );
  if (issuedAtSale)
    for (const [itemId, perUnit] of recipe) usedElsewhere[itemId] = round4(perUnit * units);
  const left = (itemId: string, perUnit: number) =>
    round4(Math.max(0, perUnit * units - (usedElsewhere[itemId] ?? 0)));
  for (const row of open) {
    const perUnit = recipe.get(row.itemId);
    const reserved = Number(row.qtyConsumption);
    if (perUnit == null) continue;
    const other = sold.byOthers.get(row.itemId);
    const isDefault = same(reserved, perUnit) || same(reserved, perUnit * units);
    const isRest = other && Math.abs(reserved - (perUnit * units - other.withSale)) <= other.slack;
    if (!isDefault && !isRest) continue;
    const rest = reserved - (other?.qty ?? 0);
    const n = isDefault ? left(row.itemId, perUnit) : rest <= other!.slack ? 0 : round4(rest);
    row.qtyConsumption = String(n);
    row.qty = String(
      round4(
        consumptionToStockQty(
          { unitsPerStockUom: row.unitsPerStockUom == null ? null : Number(row.unitsPerStockUom) },
          n,
        ),
      ),
    );
  }
  for (const row of defaults) row.qtyPerUnit = String(left(row.itemId, Number(row.qtyPerUnit)));
  return { units, usedElsewhere };
}
