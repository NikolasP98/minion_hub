import { parseDateKey } from '$lib/time/zoned';

/**
 * How an operating cost is spread over calendar days (meta spec 214). Works in cents and in plain
 * 'YYYY-MM-DD' days, so no time zone or rounding error can move a cost to another day.
 */
export type CostCadence = 'once' | 'monthly';

export interface CostSpan {
  amountCents: number;
  cadence: CostCadence;
  /** First day covered. */
  coversFrom: string;
  /** Last day covered, included. null = a monthly cost without an end. */
  coversTo: string | null;
}

export interface DayRange {
  from: string;
  to: string;
}

const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
export const isDay = (value: unknown): value is string =>
  typeof value === 'string' && parseDateKey(value) !== null;

/** Number of days from..to, both ends included. */
export const daysBetween = (from: string, to: string) => dayNumber(to) - dayNumber(from) + 1;

export const monthOf = (day: string) => day.slice(0, 7);

/** First and last day of a 'YYYY-MM' month. */
export function monthRange(month: string): DayRange {
  const [year, index] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${last}` };
}

/** The days two ranges share, or null. An open end is `to: null`. */
export function overlap(a: { from: string; to: string | null }, b: DayRange): DayRange | null {
  const from = a.from > b.from ? a.from : b.from;
  const to = a.to !== null && a.to < b.to ? a.to : b.to;
  return from <= to ? { from, to } : null;
}

/** Cents of `amount` that fall on `part`, when it is spread evenly over `whole`. The days add up. */
function share(amount: number, whole: DayRange, part: DayRange): number {
  const days = daysBetween(whole.from, whole.to);
  const upTo = (n: number) => Math.round((amount * n) / days);
  return upTo(daysBetween(whole.from, part.to)) - upTo(daysBetween(whole.from, part.from) - 1);
}

/** Cents of a cost that fall in the window, both ends included. */
export function costInWindow(cost: CostSpan, from: string, to: string): number {
  const part = overlap({ from: cost.coversFrom, to: cost.coversTo }, { from, to });
  if (!part) return 0;
  if (cost.cadence === 'once')
    return share(cost.amountCents, { from: cost.coversFrom, to: cost.coversTo! }, part);
  const first = monthRange(monthOf(part.from));
  const last = monthRange(monthOf(part.to));
  if (first.from === last.from) return share(cost.amountCents, first, part);
  const index = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));
  return (
    share(cost.amountCents, first, { from: part.from, to: first.to }) +
    cost.amountCents * (index(last.from) - index(first.from) - 1) +
    share(cost.amountCents, last, { from: last.from, to: part.to })
  );
}

/** How many days of the window have at least one of these costs. */
export function coveredDays(
  costs: readonly Pick<CostSpan, 'coversFrom' | 'coversTo'>[],
  from: string,
  to: string,
): number {
  const parts = costs
    .map((cost) => overlap({ from: cost.coversFrom, to: cost.coversTo }, { from, to }))
    .filter((part) => part !== null)
    .sort((a, b) => a.from.localeCompare(b.from));
  let days = 0;
  let until = -Infinity;
  for (const part of parts) {
    const end = dayNumber(part.to);
    const start = Math.max(dayNumber(part.from), until + 1);
    if (end >= start) days += end - start + 1;
    until = Math.max(until, end);
  }
  return days;
}

/** The picked days of the result page. Anything incomplete, and "all time", is the current month. */
export function resolveResultWindow(url: URL, today: string): DayRange {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (url.searchParams.get('range') === 'all' || !isDay(from) || !isDay(to))
    return monthRange(monthOf(today));
  return from <= to ? { from, to } : { from: to, to: from };
}
