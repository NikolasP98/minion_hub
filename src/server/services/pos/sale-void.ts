import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { finSettings } from '$server/db/pg-finance-schema';
import {
  posClientLedger,
  posEmissions,
  posPayments,
  posTicketLines,
  type PosTicket,
} from '$server/db/pg-pos-schema';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { isPastVoidWindow, voidLastDay, VOID_REASON_MAX } from '$lib/pos/void-window';
import { PosError } from './errors';
import { storedMinorNumber, storedMoneyMinor } from './money';
import { getPosSettingsInTx } from './settings';

/**
 * What decides whether a sale can be voided from its own page, and what its dialog
 * tells the person before they confirm. The page reads it; `voidTicket` reads it
 * again under the sale's lock and refuses on it, so the page is never the check.
 */
export interface SaleVoidState {
  windowDays: number;
  /** Last calendar day (org time zone) the sale can be voided, `YYYY-MM-DD`. */
  lastDay: string;
  tooOld: boolean;
  /** `serie-number` of a real tax document that stands (or may yet be accepted). */
  taxDocument: string | null;
  /** What came in from outside, per method. `drawer` = cash handed over from the till. */
  money: { method: string; label: string; amount: number; drawer: boolean }[];
  /** Store credit the sale spent. Any void returns it to the client's balance. */
  creditUsed: number;
  /** The payments no longer say the same as the credit ledger (a method was changed later). */
  creditMismatch: boolean;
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
  const [document] = await tx
    .select({ serie: posEmissions.serie, correlativo: posEmissions.correlativo })
    .from(posEmissions)
    .where(
      and(
        eq(posEmissions.orgId, orgId),
        eq(posEmissions.ticketId, ticket.id),
        ne(posEmissions.environment, 'beta'),
        inArray(posEmissions.status, ['accepted', 'pending']),
      ),
    )
    .limit(1);

  const ledger = await tx
    .select({ amount: posClientLedger.amount })
    .from(posClientLedger)
    .where(
      and(
        eq(posClientLedger.orgId, orgId),
        eq(posClientLedger.ticketId, ticket.id),
        eq(posClientLedger.kind, 'redemption'),
      ),
    );
  const creditUsed = ledger.reduce((sum, row) => sum - storedMoneyMinor(row.amount), 0n);

  const payments = await tx
    .select({ method: posPayments.method, amount: posPayments.amount })
    .from(posPayments)
    .where(
      and(
        eq(posPayments.orgId, orgId),
        eq(posPayments.ticketId, ticket.id),
        sql`${posPayments.metadata}->>'voidOf' is null`,
      ),
    );
  const byMethod = new Map<string, bigint>();
  for (const p of payments)
    byMethod.set(p.method, (byMethod.get(p.method) ?? 0n) + storedMoneyMinor(p.amount));
  const money: SaleVoidState['money'] = [];
  let creditPaid = 0n;
  for (const [id, minor] of byMethod) {
    if (minor === 0n) continue;
    const method = methods.find((m) => m.id === id);
    if (method?.drawsOnCredit) creditPaid += minor;
    else
      money.push({
        method: id,
        label: method?.label ?? id,
        amount: storedMinorNumber(minor),
        drawer: method?.takesTendered ?? false,
      });
  }
  return {
    windowDays: voidWindowDays,
    lastDay,
    tooOld: isPastVoidWindow(lastDay, new Date(), timeZone),
    taxDocument: document ? `${document.serie}-${document.correlativo}` : null,
    money,
    creditUsed: storedMinorNumber(creditUsed),
    creditMismatch: creditPaid !== creditUsed,
  };
}

/** The refusals of a void from the page of a sale, beyond those every void has. */
export async function assertSalePageVoidInTx(
  tx: CoreTx,
  orgId: string,
  ticket: { id: string; submittedAt: Date },
  refund: 'cash' | 'credit' | 'none',
): Promise<void> {
  const state = await saleVoidStateInTx(tx, orgId, ticket);
  if (state.tooOld) throw new PosError('sale is past the void window', 'void_too_old');
  if (state.taxDocument)
    throw new PosError('ticket has a tax document: requires a credit note', 'emitted');
  // Any other choice would return the credit once from the ledger and once more as money.
  if (state.creditMismatch && refund !== 'none')
    throw new PosError('payments and store credit of the sale disagree', 'credit_mismatch');
  // TODO(handoff): `credit` counts the store credit the sale spent as new money, so it would come
  // back twice. minion_hub PR 1659 fixes that in `voidTicket`; remove this refusal (and the hint in
  // SalePageVoidDialog) once it is on master. See minion-meta
  // proposals/2026-12-27-hub-void-from-sale-page-open-ends.md.
  if (state.creditUsed > 0 && refund === 'credit')
    throw new PosError('the store credit used already returns by itself', 'credit_returns');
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
