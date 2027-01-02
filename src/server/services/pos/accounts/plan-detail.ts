import { and, eq, notInArray, sql } from 'drizzle-orm';
import { posTicketLines, posTickets, type PosPaymentPlan } from '$server/db/pg-pos-schema';
import type { CoreTx } from '$server/db/with-org-core';
import {
  nextDueInstalment,
  planProgress,
  readDueSchedule,
  type ScheduleIssue,
  type DueInstalment,
} from '../../pos-accounts.logic';
import { checkedPlan } from '../read-money';
import { requirePosCurrency } from '../money';

/** Derive paid-to-date from the plan's ticket lines, excluding voided tickets. */
export async function paidLinesInTx(
  tx: CoreTx,
  orgId: string,
  planId: string,
): Promise<{ total: string | null }[]> {
  const rows = await tx
    .select({ total: posTicketLines.total, currency: posTickets.currency })
    .from(posTicketLines)
    .innerJoin(
      posTickets,
      and(eq(posTickets.id, posTicketLines.ticketId), eq(posTickets.orgId, orgId)),
    )
    .where(
      and(
        eq(posTicketLines.orgId, orgId),
        eq(posTicketLines.planId, planId),
        notInArray(sql<string>`${posTickets.status}`, ['void', 'voided']),
      ),
    );
  return rows.map(({ total, currency }) => {
    requirePosCurrency(currency);
    return { total };
  });
}

export interface PlanDetail {
  plan: PosPaymentPlan;
  /** Sum of this plan's ticket lines over non-void tickets. */
  paidToDate: number;
  remaining: number;
  isPaid: boolean;
  nextDue: DueInstalment | null;
  scheduleIssue: ScheduleIssue | null;
}

/** Assemble one public plan projection from its authoritative paid-line sum. */
export function planDetail(
  plan: PosPaymentPlan,
  paidLines: { total: string | number | null }[],
): PlanDetail {
  plan = checkedPlan(plan);
  const progress = planProgress(plan.totalAmount, paidLines);
  const { scheduleIssue } = readDueSchedule(plan.dueSchedule, plan.totalAmount);
  return {
    plan,
    ...progress,
    scheduleIssue,
    nextDue: nextDueInstalment(plan.dueSchedule, progress.paidToDate, plan.totalAmount),
  };
}
