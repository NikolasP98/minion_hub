import { createHash } from 'node:crypto';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { sqlStateOf } from '$server/auth/active-operator-principal';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { finSettings } from '$server/db/pg-finance-schema';
import {
  posEmissions,
  posPayments,
  posTicketLines,
  posTickets,
  type PosPayment,
  type PosTicket,
} from '$server/db/pg-pos-schema';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import {
  isPastVoidWindow,
  salePageRefusal,
  voidLastDay,
  VOID_REASON_MAX,
  type SalePageRefusal,
  type VoidPurpose,
} from '$lib/pos/void-window';
import { isLiveBookingStatus } from '$lib/components/scheduling/booking-lifecycle';
import { creditSpentInTx } from './credit-payments';
import { PosError } from './errors';
import { storedMinorNumber, storedMoneyMinor } from './money';
import { isStoredValue, neverArrivedMark, outsideMoneyMinor, usedCreditIds } from './never-arrived';
import { getPosSettingsInTx } from './settings';

/**
 * What decides whether a sale can be voided, and what the dialogs tell the person
 * before they confirm. Every screen that voids reads it; `voidTicket` reads it again
 * under the sale's lock and refuses on it, so a screen is never the check.
 */
export interface SaleVoidState {
  windowDays: number;
  /** Last calendar day (org time zone) the sale can be voided, `YYYY-MM-DD`. */
  lastDay: string;
  tooOld: boolean;
  /** The sale carries a date and time that has not come yet. */
  inFuture: boolean;
  /** A real tax document that stands, or one SUNAT has not answered yet. */
  taxDocument: 'accepted' | 'pending' | null;
  /** What came in from outside, per method. `drawer` = cash handed over from the till. */
  money: { method: string; label: string; amount: number; drawer: boolean }[];
  /** Store credit the sale spent. Any void returns it to the client's balance. */
  creditUsed: number;
  /**
   * The outside total when payment methods no longer describe which money can be returned.
   */
  moneyOutside: number | null;
  /** What the person confirms: the payments above as one value. The void sends it back. */
  paymentsRevision: string;
}

export async function saleVoidStateInTx(
  tx: CoreTx,
  orgId: string,
  ticket: { id: string; submittedAt: Date },
): Promise<SaleVoidState> {
  const { methods, voidWindowDays } = await getPosSettingsInTx(tx, orgId, { lock: false });
  // Same time zone rule as the till's own days (Lima by default).
  const [org] = await tx
    .select({ timezone: finSettings.timezone })
    .from(finSettings)
    .where(eq(finSettings.orgId, orgId))
    .limit(1);
  const timeZone = org?.timezone ?? 'America/Lima';
  const lastDay = voidLastDay(ticket.submittedAt, voidWindowDays, timeZone);

  // 'beta' is SUNAT's test environment: those documents have no legal effect.
  const documents = await tx
    .select({ status: posEmissions.status })
    .from(posEmissions)
    .where(
      and(
        eq(posEmissions.orgId, orgId),
        eq(posEmissions.ticketId, ticket.id),
        ne(posEmissions.environment, 'beta'),
        inArray(posEmissions.status, ['accepted', 'pending']),
      ),
    );

  const creditUsed = await creditSpentInTx(tx, orgId, ticket.id);

  const payments = await tx
    .select()
    .from(posPayments)
    .where(
      and(
        eq(posPayments.orgId, orgId),
        eq(posPayments.ticketId, ticket.id),
        sql`${posPayments.metadata}->>'voidOf' is null`,
      ),
    )
    .orderBy(posPayments.method, posPayments.id); // the digest needs one order
  const arrived = payments.filter((p) => !neverArrivedMark(p));
  const creditIds = new Set(usedCreditIds(payments, creditUsed, methods));
  const net = (rows: PosPayment[]) => {
    const byMethod = new Map<string, bigint>();
    for (const p of rows)
      byMethod.set(p.method, (byMethod.get(p.method) ?? 0n) + storedMoneyMinor(p.amount));
    return [...byMethod].filter(([, minor]) => minor !== 0n);
  };
  const drawer = (id: string) => methods.find((m) => m.id === id)?.takesTendered ?? false;
  const outsideRows = net(
    arrived.filter((p) => {
      const original = (p.metadata as { correctionOf?: string } | null)?.correctionOf ?? p.id;
      return !creditIds.has(original);
    }),
  );
  const money = outsideRows.map(([id, minor]) => ({
    method: id,
    label: methods.find((m) => m.id === id)?.label ?? id,
    amount: storedMinorNumber(minor),
    drawer: drawer(id),
  }));
  const outside = outsideMoneyMinor(payments, arrived, creditUsed, methods);
  const moneyOutside =
    outsideRows.every(([id]) => !isStoredValue(id, methods)) &&
    outsideRows.reduce((sum, [, minor]) => sum + minor, 0n) === outside
      ? null
      : storedMinorNumber(outside);
  /** Every method with its net amount, store credit too: each refund is recorded under its own. */
  const paid = net(arrived).map(([id, minor]) => [id, storedMinorNumber(minor), drawer(id)]);
  const now = new Date();
  return {
    windowDays: voidWindowDays,
    lastDay,
    tooOld: isPastVoidWindow(lastDay, now, timeZone),
    inFuture: ticket.submittedAt > now,
    taxDocument: documents.some((d) => d.status === 'accepted')
      ? 'accepted'
      : documents.length
        ? 'pending'
        : null,
    money,
    creditUsed: storedMinorNumber(creditUsed),
    moneyOutside,
    // A digest: a sale can have any number of methods, and the request has a fixed limit.
    paymentsRevision: createHash('sha256')
      .update(JSON.stringify([paid, storedMinorNumber(creditUsed), money, moneyOutside]))
      .digest('hex'),
  };
}

const REFUSAL: Record<SalePageRefusal, string> = {
  period_locked: 'Periodo cerrado por contabilidad',
  reconciled: 'ticket is reconciled to an invoice',
  emitted: 'ticket has a tax document: requires a credit note',
  emission_pending: 'the tax document of the ticket has no answer yet',
  void_future_sale: 'the sale is dated in the future',
  void_too_old: 'sale is past the void window',
};

/**
 * The refusals every void has, from every screen. `outsideLimit` = the day limit does not
 * reach this void (`voidScopeInTx`); nothing else can be left out.
 */
export async function assertVoidAllowedInTx(
  tx: CoreTx,
  orgId: string,
  ticket: { id: string; submittedAt: Date },
  choice: {
    /** Every request sends it (`voidTicket`). Absent only in calls inside the server. */
    paymentsRevision?: string;
    outsideLimit: boolean;
  },
): Promise<void> {
  const state = await saleVoidStateInTx(tx, orgId, ticket);
  const refusal = salePageRefusal(choice.outsideLimit ? { ...state, tooOld: false } : state);
  if (refusal) throw new PosError(REFUSAL[refusal], refusal);
  // A payment was corrected after the person read what goes back, and how.
  if (choice.paymentsRevision !== undefined && choice.paymentsRevision !== state.paymentsRevision)
    throw new PosError('the payments of the sale changed', 'payments_changed');
}

/**
 * A confirmed missed void has one anchor. Locking that row freezes its status and
 * its ungrouped membership. Locks on every line freeze existing links, and the
 * caller's ticket FOR UPDATE conflicts with the foreign key check for new lines.
 * The decisive check is last in the write transaction. NOWAIT refuses competing
 * booking or line writers without waiting in an inverted lock order.
 */
export async function assertMissedVisitVoidInTx(
  tx: CoreTx,
  orgId: string,
  ticketId: string,
  bookingId: string | null | undefined,
  lock: boolean,
): Promise<void> {
  const changed = () =>
    new PosError('the sale no longer has a proved missed visit', 'void_missed_visit_changed');
  if (!bookingId) throw changed();
  try {
    const bookingQuery = tx
      .select({ id: schedBookings.id })
      .from(schedBookings)
      .where(
        and(
          eq(schedBookings.orgId, orgId),
          eq(schedBookings.id, bookingId),
          eq(schedBookings.status, 'no_show'),
          sql`nullif(${schedBookings.metadata} ->> 'groupId', '') is null`,
        ),
      );
    const [booking] = await (lock ? bookingQuery.for('update', { noWait: true }) : bookingQuery);
    if (!booking) throw changed();

    const linesQuery = tx
      .select({ bookingId: posTicketLines.bookingId })
      .from(posTicketLines)
      .where(and(eq(posTicketLines.orgId, orgId), eq(posTicketLines.ticketId, ticketId)))
      .orderBy(posTicketLines.id);
    const lines = await (lock ? linesQuery.for('update', { noWait: true }) : linesQuery);
    if (
      !lines.some((line) => line.bookingId === booking.id) ||
      lines.some((line) => line.bookingId && line.bookingId !== booking.id)
    )
      throw changed();
  } catch (error) {
    if (sqlStateOf(error) === '55P03') throw changed();
    throw error;
  }
}

/**
 * Whether a void is outside the day limit, and the appointments it cancels. The caller only says
 * what the void is for; this decides from the sale itself.
 *
 * `appointment`: the sale charged a live or cancelled appointment of the selected visit.
 * The void cancels live matches in its own transaction. A follow-up sale can prove
 * a detached line through that transaction's record. A service that was never
 * booked or was completed does not qualify here. The confirmed missed path
 * proves its narrower eligibility separately and never cancels a booking.
 *
 * `recharge`: the sale holds a product and the till can be filled from it.
 */
// TODO(handoff): a `recharge` voids first and charges in a later request. One request should do both;
// the sale keeps its purpose until then. See minion-meta
// proposals/2026-12-27-hub-void-from-sale-page-open-ends.md.
export async function voidScopeInTx(
  tx: CoreTx,
  orgId: string,
  ticketId: string,
  purpose: VoidPurpose,
  visitIds: string[],
): Promise<{ outsideLimit: boolean; cancelIds: string[] }> {
  const inside = { outsideLimit: false, cancelIds: [] };
  if (purpose !== 'appointment' && purpose !== 'recharge') return inside;
  const lines = await tx
    .select({
      id: posTicketLines.id,
      kind: posTicketLines.kind,
      planId: posTicketLines.planId,
      redemptionId: posTicketLines.redemptionId,
      bookingId: posTicketLines.bookingId,
      status: schedBookings.status,
    })
    .from(posTicketLines)
    .leftJoin(
      schedBookings,
      and(eq(schedBookings.id, posTicketLines.bookingId), eq(schedBookings.orgId, orgId)),
    )
    .where(and(eq(posTicketLines.orgId, orgId), eq(posTicketLines.ticketId, ticketId)));
  if (purpose === 'recharge')
    return {
      outsideLimit:
        lines.some((l) => l.kind === 'product') && lines.every((l) => !l.planId && !l.redemptionId),
      cancelIds: [],
    };
  const ofVisit = lines.filter((l) => l.bookingId && visitIds.includes(l.bookingId));
  const live = ofVisit.filter((l) => l.status && isLiveBookingStatus(l.status));
  if (live.length || ofVisit.some((l) => l.status === 'cancelled' || l.status === 'rejected'))
    return {
      outsideLimit: true,
      cancelIds: [...new Set(live.map((l) => l.bookingId!))].sort(),
    };

  const detached = new Set(
    lines.filter((l) => l.kind === 'service' && !l.bookingId).map((l) => l.id),
  );
  if (!visitIds.length || !detached.size) return inside;
  const previous = await tx
    .select({
      bookingId: posTicketLines.bookingId,
      followups: sql<unknown>`${posTickets.metadata}->'voidAppointmentFollowups'`,
    })
    .from(posTicketLines)
    .innerJoin(
      posTickets,
      and(
        eq(posTickets.id, posTicketLines.ticketId),
        eq(posTickets.orgId, orgId),
        eq(posTickets.status, 'void'),
      ),
    )
    .innerJoin(
      schedBookings,
      and(
        eq(schedBookings.id, posTicketLines.bookingId),
        eq(schedBookings.orgId, orgId),
        eq(schedBookings.status, 'cancelled'),
      ),
    )
    .where(
      and(
        eq(posTicketLines.orgId, orgId),
        inArray(posTicketLines.bookingId, visitIds),
        sql`${posTickets.metadata} ? 'voidAppointmentFollowups'`,
      ),
    );
  return {
    outsideLimit: previous.some(({ bookingId, followups }) => {
      const ids = (followups as Record<string, unknown> | null)?.[bookingId!];
      return Array.isArray(ids) && ids.some((id) => typeof id === 'string' && detached.has(id));
    }),
    cancelIds: [],
  };
}

/** Trimmed reason; required only where the person is asked for it. */
export function checkedVoidReason(raw: string | undefined, required: boolean): string {
  const reason = raw?.trim() ?? '';
  if (required && !reason) throw new PosError('a reason is required', 'void_reason_required');
  if (reason.length > VOID_REASON_MAX)
    throw new PosError(`the reason is over ${VOID_REASON_MAX} characters`, 'void_reason_too_long');
  return reason;
}

/** What the page of a sale shows and asks when a manager voids it. */
export function getSaleVoid(
  ctx: CoreCtx,
  ticket: Pick<PosTicket, 'id' | 'submittedAt'>,
): Promise<SaleVoidState & { appointments: { id: string; status: string; start: Date }[] }> {
  return withOrgCore(ctx, async (tx) => {
    const state = await saleVoidStateInTx(tx, ctx.tenantId, ticket);
    const appointments = await tx
      .selectDistinct({
        id: schedBookings.id,
        status: schedBookings.status,
        start: schedBookings.startTime,
      })
      .from(posTicketLines)
      .innerJoin(
        schedBookings,
        and(eq(schedBookings.id, posTicketLines.bookingId), eq(schedBookings.orgId, ctx.tenantId)),
      )
      .where(and(eq(posTicketLines.orgId, ctx.tenantId), eq(posTicketLines.ticketId, ticket.id)))
      .orderBy(schedBookings.startTime);
    return { ...state, appointments };
  });
}
