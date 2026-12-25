import { dateKeyAddDays } from '$lib/time/zoned';
import { isDay, monthOf, monthRange, type DayRange } from './cost-allocation';

/**
 * Where the sales of the result come from, month by month (meta spec 219). Every month has exactly
 * one source, so no sale is matched to an invoice and none counts twice inside a month.
 */
export type SalesSource = 'invoices' | 'till';

export interface MonthSource {
  source: SalesSource;
  /** Only for `till`: the tax rate in force when the till was chosen. */
  taxRate?: number;
}

/** Applies from the first day of `from` ('YYYY-MM') until the next entry. */
export interface SourceEntry extends MonthSource {
  from: string;
}

export interface SourcePart extends DayRange, MonthSource {}

const INVOICES: MonthSource = { source: 'invoices' };

export const isMonth = (value: unknown): value is string =>
  typeof value === 'string' && isDay(`${value}-01`);
const isRate = (value: unknown) => typeof value === 'number' && value >= 0 && value < 1;

const monthSource = ({ source, taxRate }: MonthSource): MonthSource =>
  source === 'till' ? { source, taxRate } : INVOICES;
const same = (a: MonthSource, b: MonthSource) => a.source === b.source && a.taxRate === b.taxRate;

/** Throws on a value it does not understand: a guessed source would show a wrong result. */
export function readSalesSource(stored: unknown): SourceEntry[] {
  const list = (stored ?? []) as SourceEntry[];
  const valid =
    Array.isArray(list) &&
    list.every(
      (entry, i) =>
        isMonth(entry?.from) &&
        (entry.source === 'invoices' || (entry.source === 'till' && isRate(entry.taxRate))) &&
        (i === 0 || list[i - 1].from < entry.from),
    );
  if (!valid) throw new Error('the stored sales source cannot be read');
  return list.map((entry) => ({ from: entry.from, ...monthSource(entry) }));
}

export function sourceOfMonth(list: readonly SourceEntry[], month: string): MonthSource {
  const entry = list.findLast(({ from }) => from <= month);
  return entry ? monthSource(entry) : INVOICES;
}

/** The new list: the choice replaces every entry from its month on. */
export function chooseSource(
  list: readonly SourceEntry[],
  source: SalesSource,
  from: string,
  taxRate: number,
): SourceEntry[] {
  const kept = list.filter((entry) => entry.from < from);
  const chosen = monthSource({ source, taxRate });
  return same(sourceOfMonth(kept, from), chosen) ? kept : [...kept, { from, ...chosen }];
}

/** The first closed month whose source or tax rate would differ, or null. */
export function closedMonthSwitched(
  before: readonly SourceEntry[],
  after: readonly SourceEntry[],
  closedMonths: readonly string[],
): string | null {
  return (
    [...closedMonths]
      .sort()
      .find((month) => !same(sourceOfMonth(before, month), sourceOfMonth(after, month))) ?? null
  );
}

/** The window in parts with one source each, cut on the first day of the month of each change. */
export function cutWindow(list: readonly SourceEntry[], { from, to }: DayRange): SourcePart[] {
  const starts = list
    .map((entry) => monthRange(entry.from).from)
    .filter((d) => d > from && d <= to);
  return [from, ...starts].map((start, i) => ({
    from: start,
    to: starts[i] ? dateKeyAddDays(starts[i], -1)! : to,
    ...sourceOfMonth(list, monthOf(start)),
  }));
}
