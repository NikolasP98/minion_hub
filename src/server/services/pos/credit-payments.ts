import { and, eq, sql } from 'drizzle-orm';
import { posClientLedger, type PosPayment } from '$server/db/pg-pos-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { storedMoneyMinor } from './money';

type Methods = readonly { id: string; drawsOnCredit: boolean | null }[];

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

/**
 * The payments of one sale that spent the client's credit. The ledger decides whether
 * and how much; it does not name the payment. Settings name it, but only when they add
 * up with the ledger, because a method can be changed or removed after the sale. When
 * they do not add up, every payment of that sale counts as credit.
 */
export function creditPaymentIds(
  payments: Pick<PosPayment, 'id' | 'method' | 'amount' | 'metadata'>[],
  spent: bigint,
  methods: Methods,
): string[] {
  if (spent === 0n) return [];
  const sold = payments.flatMap((p) => {
    const meta = p.metadata as { kind?: string; changedFrom?: string } | null;
    if (meta?.kind === 'refund' || meta?.kind === 'correction') return [];
    const method = meta?.changedFrom ?? p.method;
    const drawsOnCredit = methods.find((m) => m.id === method)?.drawsOnCredit;
    return [{ id: p.id, minor: storedMoneyMinor(p.amount), drawsOnCredit }];
  });
  const sum = (rows: typeof sold) => rows.reduce((total, row) => total + row.minor, 0n);
  const credit = sold.filter((p) => p.drawsOnCredit === true);
  const notOutside = sold.filter((p) => p.drawsOnCredit !== false);
  const match = [credit, notOutside].find((rows) => sum(rows) === spent) ?? sold;
  return match.map((p) => p.id);
}
