/**
 * What is left to do for one appointment, in the hub's own order: accept it, complete it (which
 * posts the products used), charge what is owed, hand over the receipt, book the next one.
 * Charging before completing is allowed, as in the till; completing is what moves the stock.
 */
import type { StepTrailState } from '$lib/components/ui';
import { isInactiveMemberStatus } from '../booking-groups';
import { chargeableRows, type VisitProductLine, type VisitRow } from '../visit';

export type JourneyStepId = 'confirm' | 'complete' | 'charge' | 'receipt' | 'next';
/** Why nothing is charged here, or how it is: `till` = needs the full till (a price is missing). */
export type ChargeKind = 'owed' | 'till' | 'plan' | 'paid' | 'package' | 'free';

export interface JourneyStep {
  id: JourneyStepId;
  state: StepTrailState;
  /** The viewer may act on it. A finished step has nothing to act on. */
  allowed: boolean;
  charge?: ChargeKind;
}
export interface JourneyInput {
  status: string;
  rows: readonly VisitRow[];
  products: readonly VisitProductLine[];
  plan: { isPaid: boolean } | null;
  /** Sales of this appointment that were not voided. */
  sales: number;
  can: { edit: boolean; charge: boolean; book: boolean };
}

export function chargeKind({
  rows,
  products,
  plan,
}: Pick<JourneyInput, 'rows' | 'products' | 'plan'>): ChargeKind {
  const owed = chargeableRows(rows);
  const goods = products.filter((p) => !p.paid);
  if (owed.length || goods.length)
    return owed.some((r) => r.price === null) || goods.some((p) => p.unitPrice === null)
      ? 'till'
      : 'owed';
  const active = rows.filter((r) => !isInactiveMemberStatus(r.status));
  if (plan && !plan.isPaid && active.some((r) => r.funding === 'plan')) return 'plan';
  if (active.some((r) => r.funding === 'grant')) return 'package';
  return active.some((r) => r.paid) || plan?.isPaid ? 'paid' : 'free';
}

export function journeySteps(input: JourneyInput): JourneyStep[] {
  const { status, rows, sales, can } = input;
  const next: JourneyStep = { id: 'next', state: 'upcoming', allowed: can.book };
  const receipt: JourneyStep = { id: 'receipt', state: 'done', allowed: true };
  if (isInactiveMemberStatus(status))
    return [...(sales ? [receipt] : []), { ...next, state: 'current' }];

  const live = rows.filter((r) => !isInactiveMemberStatus(r.status));
  const completed = live.length > 0 && live.every((r) => r.status === 'completed');
  const charge = chargeKind(input);
  const owes = charge === 'owed' || charge === 'till' || charge === 'plan';
  const steps: JourneyStep[] = [
    { id: 'confirm', state: status === 'pending' ? 'upcoming' : 'done', allowed: can.edit },
    { id: 'complete', state: completed ? 'done' : 'upcoming', allowed: can.edit },
    { id: 'charge', state: owes ? 'upcoming' : 'done', allowed: can.charge, charge },
  ];
  if (sales) steps.push(receipt);
  else if (owes) steps.push({ ...receipt, state: 'upcoming' });
  steps.push(next);
  const first = steps.find((s) => s.state !== 'done');
  if (first) first.state = 'current';
  return steps;
}
