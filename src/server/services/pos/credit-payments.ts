import { and, eq, sql } from 'drizzle-orm';
import { posClientLedger, type PosPayment } from '$server/db/pg-pos-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { storedMoneyMinor } from './money';

/** What this sale took from the client's credit, by its own ledger rows. */
export async function creditSpentInTx(
  tx: CoreTx,
  orgId: string,
  ticketId: string,
): Promise<bigint> {
  const [row] = await tx
    .select({ spent: sql<string>`coalesce(-sum(${posClientLedger.amount}), 0)` })
    .from(posClientLedger)
    .where(
      and(
        eq(posClientLedger.orgId, orgId),
        eq(posClientLedger.ticketId, ticketId),
        eq(posClientLedger.kind, 'redemption'),
      ),
    );
  return storedMoneyMinor(row?.spent ?? '0');
}

export function creditSpent(ctx: CoreCtx, ticketId: string): Promise<bigint> {
  return withOrgCore(ctx, (tx) => creditSpentInTx(tx, ctx.tenantId, ticketId));
}

type Payment = Pick<PosPayment, 'id' | 'amount' | 'metadata'>;

/** Written on the payment at the sale; a later change of method or settings keeps it. */
export function paidWithCredit(payment: { metadata: unknown }): boolean {
  return (payment.metadata as { paidWithCredit?: boolean } | null)?.paidWithCredit === true;
}

/**
 * The payments that spent the client's credit, or null when the sale does not say so
 * for certain: it was sold before the stamp existed, or its stamps do not add up to
 * the ledger.
 */
export function stampedCreditPayments<T extends Payment>(payments: T[], spent: bigint): T[] | null {
  const stamped = payments.filter(paidWithCredit);
  const total = stamped.reduce((sum, p) => sum + storedMoneyMinor(p.amount), 0n);
  return total === spent ? stamped : null;
}

/** The payments whose method cannot change. When it is not certain which payment
 *  spent the credit, that is every payment of the sale. */
export function creditPaymentIds(payments: Payment[], spent: bigint): string[] {
  if (spent === 0n) return [];
  return (stampedCreditPayments(payments, spent) ?? payments).map((p) => p.id);
}
