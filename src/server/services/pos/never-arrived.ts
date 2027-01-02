import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  posClientLedger,
  posPayments,
  posShifts,
  posTickets,
  type PosPayment,
} from '$server/db/pg-pos-schema';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { recordAuditInTx } from '../activity.service';
import { creditSpentInTx, paidWithCredit, stampedCreditPayments } from './credit-payments';
import { PosError } from './errors';
import { storedMoneyMinor } from './money';
import { isTicketPeriodLocked } from './period-locks';
import { getPosSettingsInTx } from './settings';

/**
 * A payment staff recorded but the clinic never received (a transfer that did
 * not come in, for example). The row is a financial record, so it is never
 * deleted or rewritten: it carries this mark and stops counting everywhere.
 */
export interface NeverArrivedMark {
  at: string;
  by: string | null;
  byName: string | null;
  reason?: string;
  /** Its till was already closed: the saved closing totals still include it. */
  afterClose: boolean;
}

/** THE rule for every query that adds up payments. A payment on a void sale
 *  still counts unless it is marked: the money really came in. */
export const paymentArrived: SQL = sql`${posPayments.metadata}->'neverArrived' is null`;

export function neverArrivedMark(payment: { metadata: unknown }): NeverArrivedMark | null {
  return (payment.metadata as { neverArrived?: NeverArrivedMark } | null)?.neverArrived ?? null;
}

type RowMeta = {
  kind?: string;
  correctionOf?: string;
  voidOf?: string;
  changedFrom?: string;
  soldWith?: string;
} | null;
const meta = (payment: { metadata: unknown }) => payment.metadata as RowMeta;

/** The chosen original payments plus the rows that moved them to another method. */
function rowsToMark(payments: PosPayment[], paymentIds: string[]): PosPayment[] {
  const chosen = new Set(paymentIds);
  const originals = payments.filter((p) => chosen.has(p.id));
  const isCounterRow = (p: PosPayment) =>
    meta(p)?.kind === 'refund' || meta(p)?.kind === 'correction';
  if (originals.length !== chosen.size || originals.some(isCounterRow))
    throw new PosError('payment not found on this sale', 'not_found');
  return payments.filter((p) => chosen.has(p.id) || chosen.has(meta(p)?.correctionOf ?? ''));
}

type Methods = readonly { id: string; drawsOnCredit: boolean | null }[];

/** A method that spends the client's credit. A retired legacy `credit` still is one. */
export function isStoredValue(method: string, methods: Methods): boolean {
  const policy = methods.find((m) => m.id === method);
  return policy ? policy.drawsOnCredit !== false : method === 'credit';
}

/** In-place corrections preserve the first tender. Closed-shift corrections leave the original row. */
function soldMethod(payment: Pick<PosPayment, 'method' | 'metadata'>): string {
  return meta(payment)?.soldWith ?? meta(payment)?.changedFrom ?? payment.method;
}

/**
 * The original payments that used the client's credit, so they cannot fail to arrive.
 * The rows that moved a payment to another method follow its answer. Only a credit sale
 * without a valid stamp checks the original sale method against today's settings.
 */
export function usedCreditIds(
  payments: Pick<PosPayment, 'id' | 'method' | 'amount' | 'metadata'>[],
  spent: bigint,
  methods: Methods,
): string[] {
  if (spent === 0n) return [];
  const stamped = stampedCreditPayments(payments, spent);
  if (stamped) return stamped.map((p) => p.id);
  return payments
    .filter(
      (p) => !meta(p)?.correctionOf && !meta(p)?.voidOf && isStoredValue(soldMethod(p), methods),
    )
    .map((p) => p.id);
}

/**
 * The money from outside among the payments that arrived, for a sale that spent
 * `spent` of the client's credit. The stamps from the sale name the credit payments.
 * A sale without them falls back to the ledger: a payment's method, and what that
 * method means, can change after the sale.
 */
export function outsideMoneyMinor(
  all: PosPayment[],
  arrived: PosPayment[],
  spent: bigint,
  methods: Methods,
): bigint {
  const sum = (rows: PosPayment[]) => rows.reduce((s, p) => s + storedMoneyMinor(p.amount), 0n);
  if (stampedCreditPayments(all, spent)) return sum(arrived.filter((p) => !paidWithCredit(p)));
  const atLeast = sum(arrived) - spent;
  // Equal to `atLeast` unless a payment never arrived. Then the ledger cannot tell
  // which one the credit paid, so the method at the sale does, within the ledger's limit.
  const outside = sum(all) - spent;
  const known = sum(
    arrived.filter((p) => {
      const soldWith = soldMethod(p);
      return (
        meta(p)?.kind !== 'correction' &&
        methods.find((m) => m.id === soldWith)?.drawsOnCredit === false
      );
    }),
  );
  const byMethod = known < outside ? known : outside;
  return atLeast > byMethod ? atLeast : byMethod;
}

/** Refuses before anything is written. Store credit is the clinic's own money:
 *  it cannot fail to arrive, and a void already gives it back. */
export async function assertCanMarkNeverArrived(
  tx: CoreTx,
  orgId: string,
  payments: PosPayment[],
  paymentIds: string[],
): Promise<PosPayment[]> {
  if (!paymentIds.length) return [];
  const rows = rowsToMark(payments, paymentIds);
  const spent = await creditSpentInTx(tx, orgId, rows[0].ticketId);
  const { methods } = await getPosSettingsInTx(tx, orgId, { lock: false });
  const usedCredit = usedCreditIds(payments, spent, methods);
  // An unstamped sale can outlive the method settings. Without a match to the ledger,
  // accepting a missing payment could mark the credit itself and overstate the refund.
  const identified = payments
    .filter((p) => usedCredit.includes(p.id))
    .reduce((sum, p) => sum + storedMoneyMinor(p.amount), 0n);
  if (identified !== spent || paymentIds.some((id) => usedCredit.includes(id)))
    throw new PosError('store credit cannot fail to arrive', 'stored_value');
  return rows;
}

/** Marks inside the caller's transaction, which holds the ticket FOR UPDATE.
 *  Returns the payments that did arrive. Already marked rows keep their mark. */
export async function markNeverArrivedInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  ticketId: string,
  payments: PosPayment[],
  input: {
    paymentIds: string[];
    reason?: string;
    actor: { id: string | null; name: string | null };
  },
): Promise<PosPayment[]> {
  const rows = await assertCanMarkNeverArrived(tx, ctx.tenantId, payments, input.paymentIds);
  const fresh = rows.filter((p) => !neverArrivedMark(p));
  if (fresh.length) {
    // FOR SHARE: a till cannot close between reading its state and the mark.
    const shifts = await tx
      .select({ id: posShifts.id, status: posShifts.status })
      .from(posShifts)
      .where(
        and(
          eq(posShifts.orgId, ctx.tenantId),
          inArray(posShifts.id, [...new Set(fresh.map((p) => p.shiftId))]),
        ),
      )
      .orderBy(posShifts.id)
      .for('share');
    const open = new Set(shifts.filter((s) => s.status === 'open').map((s) => s.id));
    const at = new Date().toISOString();
    const reason = input.reason?.trim();
    for (const payment of fresh) {
      const mark: NeverArrivedMark = {
        at,
        by: input.actor.id,
        byName: input.actor.name,
        ...(reason ? { reason } : {}),
        afterClose: !open.has(payment.shiftId),
      };
      await tx
        .update(posPayments)
        .set({ metadata: { ...(payment.metadata as object | null), neverArrived: mark } })
        .where(and(eq(posPayments.id, payment.id), eq(posPayments.orgId, ctx.tenantId)));
    }
    await recordAuditInTx(tx, ctx, {
      refType: 'pos_ticket',
      refId: ticketId,
      op: 'update',
      changes: [
        ...fresh
          .filter((p) => !meta(p)?.correctionOf)
          .map((p) => ({
            field: 'payment.neverArrived',
            label: 'Pago que nunca llegó',
            old: null,
            new: `${p.method} ${p.amount}`,
          })),
        ...(reason ? [{ field: 'reason', label: 'Motivo', old: null, new: reason }] : []),
      ],
      actor: input.actor,
    });
  }
  const marked = new Set(rows.map((p) => p.id));
  return payments.filter((p) => !marked.has(p.id) && !neverArrivedMark(p));
}

/** Did the void give the money back, as a refund row or as client credit? */
export async function moneyReturnedInTx(
  tx: CoreTx,
  orgId: string,
  ticketId: string,
  payments: { metadata: unknown }[],
): Promise<boolean> {
  if (payments.some((p) => meta(p)?.voidOf)) return true;
  const credit = await tx
    .select({ id: posClientLedger.id })
    .from(posClientLedger)
    .where(
      and(
        eq(posClientLedger.orgId, orgId),
        eq(posClientLedger.ticketId, ticketId),
        sql`${posClientLedger.metadata}->>'voidOf' = ${ticketId}`,
      ),
    )
    .limit(1);
  return credit.length > 0;
}

/**
 * A manager marks payments of a sale that is ALREADY void: it was voided
 * without a refund, so its money kept counting. Repeating it changes nothing.
 */
export async function markPaymentsNeverArrived(
  ctx: CoreCtx,
  id: string,
  input: {
    paymentIds: string[];
    reason?: string;
    actor: { id: string | null; name: string | null };
  },
): Promise<void> {
  await withOrgCore(ctx, async (tx) => {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    const [ticket] = await tx
      .select({ id: posTickets.id, status: posTickets.status, submittedAt: posTickets.submittedAt })
      .from(posTickets)
      .where(and(eq(posTickets.id, id), eq(posTickets.orgId, ctx.tenantId)))
      .for('update');
    if (!ticket) throw new PosError('ticket not found', 'not_found');
    const ticketId = ticket.id; // the stored spelling: a returned credit is found by it as text
    if (ticket.status !== 'void')
      throw new PosError('only a void sale can be marked afterwards', 'not_void');
    if (await isTicketPeriodLocked(tx, ctx.tenantId, ticket.submittedAt))
      throw new PosError('Periodo cerrado por contabilidad', 'period_locked');
    const payments = await tx
      .select()
      .from(posPayments)
      .where(and(eq(posPayments.orgId, ctx.tenantId), eq(posPayments.ticketId, ticketId)));
    await assertCanMarkNeverArrived(tx, ctx.tenantId, payments, input.paymentIds);
    if (await moneyReturnedInTx(tx, ctx.tenantId, ticketId, payments))
      throw new PosError('the money of this sale was already returned', 'money_returned');
    await markNeverArrivedInTx(tx, ctx, ticketId, payments, input);
  });
}
