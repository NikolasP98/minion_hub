import { dateKeyAddDays, instantDateKey } from '$lib/time/zoned';

/** Days back a sale can be voided from its own page, when the organization never chose. */
export const VOID_WINDOW_DAYS_DEFAULT = 7;
export const VOID_WINDOW_DAYS_MAX = 365;
/** One length for every reason on a void: the sale's own and that of money that never arrived. */
export const VOID_REASON_MAX = 200;

/**
 * Why a sale is voided. `page` = the button on the page of the sale: day limit and reason.
 * `till` = the list of today's sales: day limit. `appointment` = its appointment is cancelled with
 * it, `recharge` = it is charged again with another product: no day limit, once the server sees in
 * its own data that the sale is of that kind (`services/pos/sale-void.ts`).
 */
export const VOID_PURPOSES = ['page', 'till', 'appointment', 'recharge'] as const;
export type VoidPurpose = (typeof VOID_PURPOSES)[number];

/**
 * The last calendar day (org time zone, inclusive) on which a sale can be voided:
 * the day of the sale plus `days`. 0 = only the day of the sale.
 */
export function voidLastDay(submittedAt: Date, days: number, timeZone: string): string {
  return dateKeyAddDays(instantDateKey(submittedAt, timeZone), days)!;
}

/** Why a sale cannot be voided, whatever the person chooses. The last two are about the date. */
export type SalePageRefusal =
  | 'period_locked'
  | 'reconciled'
  | 'emitted'
  | 'emission_pending'
  | 'void_future_sale'
  | 'void_too_old';

/** The one order of these refusals, for the dialog (said up front) and for `voidTicket`. */
export function salePageRefusal(sale: {
  periodLocked?: boolean;
  reconciled?: boolean;
  taxDocument: 'accepted' | 'pending' | null;
  inFuture: boolean;
  tooOld: boolean;
}): SalePageRefusal | null {
  if (sale.periodLocked) return 'period_locked';
  if (sale.reconciled) return 'reconciled';
  if (sale.taxDocument) return sale.taxDocument === 'pending' ? 'emission_pending' : 'emitted';
  if (sale.inFuture) return 'void_future_sale';
  return sale.tooOld ? 'void_too_old' : null;
}

export function isPastVoidWindow(lastDay: string, now: Date, timeZone: string): boolean {
  return instantDateKey(now, timeZone) > lastDay;
}
