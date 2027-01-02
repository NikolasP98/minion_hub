import { isHttpError, json } from '@sveltejs/kit';
import { PosError } from '$server/services/pos/errors';
import { reportStoredMoneyFailure } from '$server/services/pos/telemetry';

// Leading underscore = not a SvelteKit route module, just a shared helper for
// the pos API routes (parseBody handles input-shape errors via zod; this
// handles the service's business-rule errors). Mirrors stock/_errors.ts, but
// the pos wire contract UI tasks depend on is `{error, code}` (not
// SvelteKit's default `{message}` from the `error()` helper), so this RETURNS
// a json Response the handler must `return` — SvelteKit's render_endpoint
// only special-cases thrown Redirects; a thrown plain Response becomes a 500.
const STATUS_BY_CODE: Record<string, number> = {
  operation_conflict: 409,
  operation_cancelled: 409,
  operation_actor_required: 403,
  wallet_identity_changed: 409,
  wallet_identity_unavailable: 409,
  pos_settings_changed: 409,
  invalid_stored_amount: 500,
  not_found: 404,
  no_open_shift: 409,
  // voidTicket: a store-credit refund needs a party on the ticket
  no_party: 409,
  // voidTicket, from every screen (services/pos/sale-void.ts)
  void_too_old: 409,
  void_missed_visit_changed: 409,
  void_future_sale: 409,
  emission_pending: 409,
  payments_changed: 409,
  shift_already_open: 409,
  shift_closed: 409,
  already_void: 409,
  // marking a payment as never received (pos/never-arrived.ts)
  not_void: 409,
  money_returned: 409,
  stored_value: 409,
  reconciled: 409,
  duplicate_source: 409,
  // packages / plans / client credit (spec 2026-09-13-pos-scheduling-packages-
  // payment-plans-spec.md §3) — all "the row exists, the state forbids it".
  insufficient_credit: 409,
  package_in_use: 409,
  package_exhausted: 409,
  package_expired: 409,
  package_cancelled: 409,
  // creating a tracked product: a stock item already uses the code
  stock_code_taken: 409,
  // the pack already includes a service that consumes this insumo
  package_service_consumption: 409,
  redemption_already_billed: 409,
  plan_settled: 409,
  plan_overpayment: 409,
  plan_balance_changed: 409,
  plan_cancelled: 409,
  plan_currency_mismatch: 409,
  // the line exists, another booking already claimed it
  line_already_scheduled: 409,
  // book-and-link (POST /api/pos/tickets/:id/schedule) refusals
  ticket_void: 409,
  // A correction the sale's current state does not allow (spec 120).
  line_changed: 409,
  booking_service_not_allowed: 409,
  price_change_not_allowed: 409,
  line_not_product: 409,
  price_differs: 409,
  stock_drift: 409,
  no_stock_entry: 409,
  negative_stock: 409,
  line_not_service: 400,
  slot_unavailable: 409,
  // seedShadowSeries (pos-emission.service.ts) belt-and-suspenders: the row
  // exists (an active serie already covers this org/doc_type/environment),
  // the state forbids a second one — same "exists, forbidden" class as the
  // package/plan 409s above.
  series_conflict: 409,
  // submitTicket preflight refusal (F-partial-stock-shortfall): a tracked
  // line lacks stock and the caller didn't pass allowNegativeStock.
  insufficient_stock: 409,
  // Nothing was stored; the same sale can be charged again in a few seconds.
  stock_busy: 503,
  invalid_category: 422,
  // tender correction (spec 2026-10-15 shift-scoped edits): the shared guard
  // chain's refusals, in its order.
  period_locked: 423,
  emitted: 409,
  same_method: 409,
  store_credit_change: 409,
  invalid_method: 400,
  // a closed-shift correction needs `pos:manage`; the route passes what it holds
  manage_required: 403,
  // emission on demand (spec 2026-10-15 T2): the row exists, the state forbids it
  emission_off: 409,
  already_emitted: 409,
  method_not_sunat: 409,
  nothing_to_declare: 409,
  invalid_period: 400,
  // spec 133: an appointment a sale line claims
  booking_not_found: 404,
  booking_other_client: 409,
  booking_dead: 409,
  booking_already_charged: 409,
};

/** Maps a PosError to an `{error, code}` json Response (caller must RETURN it); re-throws anything else untouched. */
export function handlePosError(e: unknown): Response {
  if (e instanceof PosError) {
    reportStoredMoneyFailure(e);
    return json(
      { error: e.message, code: e.code, ...(e.items ? { items: e.items } : {}) },
      { status: STATUS_BY_CODE[e.code] ?? 400 },
    );
  }
  throw e;
}

/**
 * An unexpected failure without the values of the request. A failed statement carries its bound
 * values in the message, and PostgreSQL's `detail` repeats the whole row: what people typed would
 * reach the server log and Sentry. Kept: the kind of error, its SQLSTATE and constraint, the frames.
 */
export function withoutBoundValues(e: unknown): unknown {
  if (isHttpError(e) || !(e instanceof Error)) return e;
  const source = (e.cause ?? e) as { code?: unknown; constraint_name?: unknown };
  const safe = new Error(
    [e.constructor.name, source.code, source.constraint_name]
      .filter((part) => typeof part === 'string')
      .join(' '),
  );
  const at = e.stack?.indexOf(e.message) ?? -1;
  safe.stack = `Error: ${safe.message}${at < 0 ? '' : e.stack!.slice(at + e.message.length)}`;
  return safe;
}
