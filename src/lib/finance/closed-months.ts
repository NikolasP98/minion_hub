import { costInWindow, monthRange, overlap, type CostSpan } from './cost-allocation';

/** What a cost counts as in a result: its share plus how it is labelled. */
export interface CountedCost extends CostSpan {
  typeId: string;
  kind: 'fixed' | 'variable';
}

/** What one cost puts into one month, as a comparable text. '' = nothing. */
function countedIn(cost: CountedCost | null, month: string): string {
  if (!cost) return '';
  const range = monthRange(month);
  const days = overlap({ from: cost.coversFrom, to: cost.coversTo }, range);
  if (!days) return '';
  return [
    costInWindow(cost, range.from, range.to),
    cost.typeId,
    cost.kind,
    days.from,
    days.to,
  ].join('|');
}

/**
 * The first closed month that this change would alter, or null. Months are compared as the plain
 * 'YYYY-MM' text of `pos_period_locks.period`: turning a day into an instant would read 1 March as
 * February in a time zone behind UTC.
 */
export function closedMonthChanged(
  before: CountedCost | null,
  after: CountedCost | null,
  closedMonths: readonly string[],
): string | null {
  return (
    [...closedMonths]
      .sort()
      .find((month) => countedIn(before, month) !== countedIn(after, month)) ?? null
  );
}
