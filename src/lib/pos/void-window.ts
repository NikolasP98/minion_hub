import { dateKeyAddDays, instantDateKey } from '$lib/time/zoned';

/** Days back a sale can be voided from its own page, when the organization never chose. */
export const VOID_WINDOW_DAYS_DEFAULT = 7;
export const VOID_WINDOW_DAYS_MAX = 365;
export const VOID_REASON_MAX = 300;

/**
 * The last calendar day (org time zone, inclusive) on which a sale can be voided:
 * the day of the sale plus `days`. 0 = only the day of the sale.
 */
export function voidLastDay(submittedAt: Date, days: number, timeZone: string): string {
  return dateKeyAddDays(instantDateKey(submittedAt, timeZone), days)!;
}

export function isPastVoidWindow(lastDay: string, now: Date, timeZone: string): boolean {
  return instantDateKey(now, timeZone) > lastDay;
}
