/**
 * A sale line and the appointment it charges (meta spec 133).
 *
 * One treatment, one appointment, and its supplies leave stock once. The rules
 * here are shared by the till (submit, account detail, ticket read), the
 * schedule step (`bookAndLinkTicketLine`) and completion (`realizeAccrualsInTx`),
 * so they live on the schema alone and import no service.
 *
 * The MARK: a line whose supplies left at the sale (a package session or a
 * bundle charged without an appointment) that gets an appointment AFTER the
 * sale writes `metadata.issuedAtSale` on that appointment. Completion of a
 * marked appointment issues nothing. `issuedTwice` records the case where the
 * appointment had already issued its own movement before the link.
 *
 * A sale that was short issued only PART of the line: `metadata.issuedInPartAtSale`
 * says how much. That appointment reserves and issues the rest like any other.
 */
import { and, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { RETIRED_SERVICE_STATUS } from '$lib/components/scheduling/booking-lifecycle';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { crmContacts } from '$server/db/pg-crm-schema';
import { PosError } from './errors';

export interface SaleStockMark {
  ticketId: string;
  humanId: string;
  lineId: string;
  at: string;
}

/** What a short sale did issue for its line: stock units, and the same in the recipe's unit. */
export interface SalePartItem {
  itemId: string;
  qty: number;
  qtyConsumption: number;
}
export type SalePartMark = SaleStockMark & { items: SalePartItem[] };

/** An appointment that a cart or pending line may charge. */
export interface AppointmentChoice {
  bookingId: string;
  productId: string | null;
  startTime: string;
  status: string;
}

export interface SaleClient {
  partyId: string | null;
  crmContactId: string | null;
}

/** Statuses that can never be charged: the appointment is gone or did not happen. */
export const UNCHARGEABLE_STATUSES = [
  'cancelled',
  'rejected',
  'no_show',
  RETIRED_SERVICE_STATUS,
] as const;
/** Statuses that make a line's claim on an appointment invalid at submit (FR-006). */
export const DEAD_FOR_SALE = new Set<string>(['cancelled', 'rejected', RETIRED_SERVICE_STATUS]);
/** Matching looks this far around now (spec 133 assumption: older ones are stale). */
export const CHOICE_WINDOW_DAYS = 30;
const CHOICE_LIMIT = 20;

function asMark(v: unknown): SaleStockMark | null {
  const m = v as Partial<SaleStockMark> | null | undefined;
  return m && typeof m.ticketId === 'string' && typeof m.lineId === 'string'
    ? {
        ticketId: m.ticketId,
        humanId: String(m.humanId ?? ''),
        lineId: m.lineId,
        at: String(m.at ?? ''),
      }
    : null;
}

/** `metadata.issuedAtSale` of a booking row, or null. The one reader of the shape. */
export function issuedAtSaleOf(metadata: unknown): SaleStockMark | null {
  return asMark((metadata as { issuedAtSale?: unknown } | null)?.issuedAtSale);
}

/** `metadata.issuedTwice` of a booking row, or null. */
export function issuedTwiceOf(metadata: unknown): SaleStockMark | null {
  return asMark((metadata as { issuedTwice?: unknown } | null)?.issuedTwice);
}

/** `metadata.issuedInPartAtSale` of a booking row, or null. */
export function issuedInPartOf(metadata: unknown): SalePartMark | null {
  const raw = (metadata as { issuedInPartAtSale?: { items?: unknown } } | null)?.issuedInPartAtSale;
  const mark = asMark(raw);
  return mark && Array.isArray(raw?.items) ? { ...mark, items: raw.items as SalePartItem[] } : null;
}

/** The sale owns stock of this appointment, all of it or a part. */
export const saleOwnsStockOf = (metadata: unknown): boolean =>
  Boolean(issuedAtSaleOf(metadata) || issuedTwiceOf(metadata) || issuedInPartOf(metadata));

/**
 * Same client: the same party, the same CRM contact, or a party-less booking
 * whose CRM contact belongs to the sale's party (how the agenda matches them).
 * A sale with no client only matches a booking with no client.
 */
export async function sameClientInTx(
  tx: CoreTx,
  orgId: string,
  booking: SaleClient,
  sale: SaleClient,
): Promise<boolean> {
  if (!sale.partyId && !sale.crmContactId) return !booking.partyId && !booking.crmContactId;
  if (booking.partyId) return booking.partyId === sale.partyId;
  if (!booking.crmContactId) return false;
  if (booking.crmContactId === sale.crmContactId) return true;
  if (!sale.partyId) return false;
  const [c] = await tx
    .select({ partyId: crmContacts.partyId })
    .from(crmContacts)
    .where(and(eq(crmContacts.orgId, orgId), eq(crmContacts.id, booking.crmContactId)))
    .limit(1);
  return c?.partyId === sale.partyId;
}

/**
 * The live sale that already charges `bookingId` through a SERVICE line, or
 * null. Product lines (a gift on the visit) and instalments may share a
 * booking; a void sale charges nothing. `exceptLineId` skips the claimant.
 */
export async function chargingSaleInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  exceptLineId?: string,
): Promise<{ ticketId: string; humanId: string } | null> {
  const [hit] = await tx
    .select({ ticketId: posTickets.id, humanId: posTickets.humanId })
    .from(posTicketLines)
    .innerJoin(
      posTickets,
      and(eq(posTickets.id, posTicketLines.ticketId), eq(posTickets.orgId, orgId)),
    )
    .where(
      and(
        eq(posTicketLines.orgId, orgId),
        eq(posTicketLines.bookingId, bookingId),
        eq(posTicketLines.kind, 'service'),
        isNull(posTicketLines.planId),
        eq(posTickets.status, 'submitted'),
        ...(exceptLineId ? [ne(posTicketLines.id, exceptLineId)] : []),
      ),
    )
    .limit(1);
  return hit ? { ticketId: hit.ticketId, humanId: hit.humanId ?? '' } : null;
}

/** The till's read of `unchargedAppointmentsInTx`, for the client account the cart loads. */
export function unchargedAppointments(
  ctx: CoreCtx,
  client: SaleClient,
): Promise<AppointmentChoice[]> {
  return withOrgCore(ctx, (tx) => unchargedAppointmentsInTx(tx, ctx.tenantId, client));
}

/**
 * The client's appointments no live sale charges yet (spec 133 FR-003):
 * not cancelled / rejected / no-show, within ±30 days of now, closest first,
 * at most 20. Completed ones stay in: a treatment is often charged after it
 * was performed (the incident's appointment was completed before the charge).
 */
export async function unchargedAppointmentsInTx(
  tx: CoreTx,
  orgId: string,
  client: SaleClient,
  now: Date = new Date(),
): Promise<AppointmentChoice[]> {
  if (!client.partyId && !client.crmContactId) return [];
  const from = new Date(now.getTime() - CHOICE_WINDOW_DAYS * 86_400_000);
  const to = new Date(now.getTime() + CHOICE_WINDOW_DAYS * 86_400_000);
  const sameClient = sql.join(
    [
      ...(client.partyId
        ? [
            sql`${schedBookings.partyId} = ${client.partyId}`,
            sql`(${schedBookings.partyId} is null and ${schedBookings.crmContactId} in (select ${crmContacts.id} from ${crmContacts} where ${crmContacts.orgId} = ${orgId} and ${crmContacts.partyId} = ${client.partyId}))`,
          ]
        : []),
      ...(client.crmContactId
        ? [
            sql`(${schedBookings.partyId} is null and ${schedBookings.crmContactId} = ${client.crmContactId})`,
          ]
        : []),
    ],
    sql` or `,
  );
  const rows = await tx
    .select({
      bookingId: schedBookings.id,
      productId: schedBookings.productId,
      startTime: schedBookings.startTime,
      status: schedBookings.status,
    })
    .from(schedBookings)
    .where(
      and(
        eq(schedBookings.orgId, orgId),
        sql`(${sameClient})`,
        notInArray(schedBookings.status, [...UNCHARGEABLE_STATUSES]),
        sql`${schedBookings.startTime} between ${from} and ${to}`,
        sql`not exists (select 1 from ${posTicketLines} l join ${posTickets} t on t.id = l.ticket_id and t.org_id = l.org_id where l.org_id = ${orgId} and l.booking_id = ${schedBookings.id} and l.kind = 'service' and l.plan_id is null and t.status = 'submitted')`,
      ),
    )
    .orderBy(sql`abs(extract(epoch from (${schedBookings.startTime} - ${now}::timestamptz)))`)
    .limit(CHOICE_LIMIT);
  return rows.map((r) => ({
    bookingId: r.bookingId,
    productId: r.productId,
    startTime: new Date(r.startTime).toISOString(),
    status: r.status,
  }));
}

/**
 * The booking's mark while it still means something: the marked line still
 * points at this booking. (A void that reversed the sale's stock removes the
 * mark itself — see `clearSaleMarksInTx`.)
 */
export async function liveSaleMarkInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
): Promise<SaleStockMark | null> {
  const [b] = await tx
    .select({ metadata: schedBookings.metadata })
    .from(schedBookings)
    .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, bookingId)))
    .limit(1);
  return whileLineChargesInTx(tx, orgId, bookingId, issuedAtSaleOf(b?.metadata));
}

/** `liveSaleMarkInTx` for a sale that issued a part. */
export async function livePartMarkInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
): Promise<SalePartMark | null> {
  const [b] = await tx
    .select({ metadata: schedBookings.metadata })
    .from(schedBookings)
    .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, bookingId)))
    .limit(1);
  return whileLineChargesInTx(tx, orgId, bookingId, issuedInPartOf(b?.metadata));
}

async function whileLineChargesInTx<T extends SaleStockMark>(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  mark: T | null,
): Promise<T | null> {
  if (!mark) return null;
  const [line] = await tx
    .select({ bookingId: posTicketLines.bookingId })
    .from(posTicketLines)
    .where(and(eq(posTicketLines.orgId, orgId), eq(posTicketLines.id, mark.lineId)))
    .limit(1);
  return line?.bookingId === bookingId ? mark : null;
}

/** Of `lines`, the ids whose booking's mark names that very line (sale swap, spec 124), with the
 *  part the sale owns; null when it owns all of the line. */
export async function markedLineIdsInTx(
  tx: CoreTx,
  orgId: string,
  lines: ReadonlyArray<{ id?: string | null; bookingId?: string | null }>,
): Promise<Map<string, SalePartItem[] | null>> {
  const byBooking = new Map<string, string>();
  for (const l of lines) if (l.id && l.bookingId) byBooking.set(l.bookingId, l.id);
  if (!byBooking.size) return new Map();
  const rows = await tx
    .select({ id: schedBookings.id, metadata: schedBookings.metadata })
    .from(schedBookings)
    .where(and(eq(schedBookings.orgId, orgId), inArray(schedBookings.id, [...byBooking.keys()])));
  const out = new Map<string, SalePartItem[] | null>();
  for (const r of rows) {
    const full = issuedAtSaleOf(r.metadata);
    const part = issuedInPartOf(r.metadata);
    const lineId = byBooking.get(r.id);
    if (full && full.lineId === lineId) out.set(lineId, null);
    else if (part && part.lineId === lineId) out.set(lineId, part.items);
  }
  return out;
}

/** Merge mark keys into a booking's metadata (never replaces other keys). */
export async function writeSaleMarkInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  patch: {
    issuedAtSale?: SaleStockMark;
    issuedInPartAtSale?: SalePartMark;
    issuedTwice?: SaleStockMark;
  },
): Promise<void> {
  await tx
    .update(schedBookings)
    .set({
      metadata: sql`coalesce(${schedBookings.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
    })
    .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, bookingId)));
}

/**
 * Void of `ticketId` reversed its stock: drop every mark naming it and return
 * the bookings that carried one, so the caller can give their consumption back.
 */
export async function clearSaleMarksInTx(
  tx: CoreTx,
  orgId: string,
  ticketId: string,
): Promise<
  Array<{
    id: string;
    status: string;
    productId: string | null;
    twice: boolean;
    /** The part that came back, when the sale had issued only a part. */
    part: SalePartItem[] | null;
  }>
> {
  const named = and(
    eq(schedBookings.orgId, orgId),
    sql`${ticketId} in (${schedBookings.metadata} -> 'issuedAtSale' ->> 'ticketId', ${schedBookings.metadata} -> 'issuedInPartAtSale' ->> 'ticketId')`,
  );
  const rows = await tx
    .select({
      id: schedBookings.id,
      status: schedBookings.status,
      productId: schedBookings.productId,
      metadata: schedBookings.metadata,
    })
    .from(schedBookings)
    .where(named)
    .for('update');
  if (!rows.length) return [];
  await tx
    .update(schedBookings)
    .set({
      metadata: sql`${schedBookings.metadata} - 'issuedAtSale' - 'issuedInPartAtSale' - 'issuedTwice'`,
    })
    .where(named);
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    productId: r.productId,
    twice: issuedTwiceOf(r.metadata) !== null,
    part: issuedInPartOf(r.metadata)?.items ?? null,
  }));
}

/**
 * Every appointment the sale's lines claim, checked under a row lock (spec 133
 * FR-006, research R3/R7). Locks in id order so two sales never deadlock.
 * Product lines and instalments only need org and client; a service line must
 * also be the only live charge of that appointment.
 */
export async function assertLineBookingsInTx(
  tx: CoreTx,
  orgId: string,
  lines: ReadonlyArray<{ kind: string; bookingId?: string | null; planId?: string | null }>,
  client: SaleClient,
): Promise<void> {
  const ids = [...new Set(lines.flatMap((l) => (l.bookingId ? [l.bookingId] : [])))].sort();
  for (const id of ids) {
    const [b] = await tx
      .select({
        id: schedBookings.id,
        status: schedBookings.status,
        partyId: schedBookings.partyId,
        crmContactId: schedBookings.crmContactId,
      })
      .from(schedBookings)
      .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, id)))
      .limit(1)
      .for('update');
    if (!b) throw new PosError('appointment not found', 'booking_not_found');
    if (DEAD_FOR_SALE.has(b.status)) throw new PosError('appointment is cancelled', 'booking_dead');
    // Only a CONFLICT refuses: the agenda handoff carries the party alone, so a
    // contact-only appointment reaches the till as a client-less sale (today's path).
    const bothKnown = (b.partyId || b.crmContactId) && (client.partyId || client.crmContactId);
    if (bothKnown && !(await sameClientInTx(tx, orgId, b, client)))
      throw new PosError('appointment belongs to another client', 'booking_other_client');
    const charges = lines.some((l) => l.bookingId === id && l.kind === 'service' && !l.planId);
    if (!charges) continue;
    const other = await chargingSaleInTx(tx, orgId, id);
    if (other)
      throw new PosError(
        `appointment already charged on ${other.humanId}`,
        'booking_already_charged',
      );
  }
}
