import * as m from '$lib/paraglide/messages';

/** What a refused sale says to the cashier, for the refusals that need no more than a sentence. */
export function ticketFailureMessage(code: string | null | undefined): string | null {
  switch (code) {
    case 'no_open_shift':
      return m.pos_no_open_shift();
    case 'insufficient_credit':
      return m.pos_acct_insufficient_credit();
    case 'package_requires_customer':
      return m.pos_pkg_requires_customer();
    case 'identity_document_required':
      return m.pos_customer_identity_required();
    case 'phone_required':
      return m.pos_customer_phone_required();
    // Spec 133: the server re-checks every appointment the sale claims.
    case 'booking_other_client':
      return m.pos_sell_appt_other_client();
    case 'booking_not_found':
    case 'booking_dead':
      return m.pos_sell_appt_gone();
    case 'booking_service_not_allowed':
      return m.sched_correction_error_manual();
    case 'stock_busy':
      return m.busy_try_again();
    default:
      return null;
  }
}
