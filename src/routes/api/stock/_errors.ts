import { error } from '@sveltejs/kit';
import { StockError } from '$server/services/stock.service';
import * as m from '$lib/paraglide/messages';

// Leading underscore = not a SvelteKit route module, just a shared helper for
// the stock API routes (parseBody handles input-shape errors via zod; this
// handles the service's business-rule errors).
const STATUS_BY_CODE: Record<string, number> = {
  not_found: 404,
  not_draft: 409,
  not_submitted: 409,
  negative_stock: 409,
  no_ledger: 409,
  count_adjustment: 409,
  booking_date_required: 409,
  booking_stock_issued_at_sale: 409,
  checkpoint_changed: 409,
  cycle: 409,
  invoice_not_found: 404,
  product_not_found: 404,
  duplicate_invoice: 409,
  default_warehouse: 409,
  has_stock: 409,
  has_children: 409,
  warehouse_archived: 409,
  exchange_party_required: 422,
  exchange_needs_both_sides: 422,
  exchange_item_both_sides: 422,
};

/** Maps a StockError to the right HTTP error; re-throws anything else untouched.
 *  `code` rides along on the body so callers that need to distinguish sibling
 *  409s (e.g. the three warehouse-archive guards) don't have to string-match
 *  the message. */
export function handleStockError(e: unknown): never {
  if (e instanceof StockError) {
    const count = e.details?.count;
    const sale = e.details?.sale;
    const message =
      e.code === 'count_adjustment' && typeof count === 'string'
        ? m.stock_checkpoint_adjustment_refusal({ count })
        : e.code === 'booking_date_required'
          ? m.sched_complete_booking_date_required()
          : e.code === 'booking_stock_issued_at_sale' && typeof sale === 'string'
            ? m.sched_complete_issued_at_sale({ sale })
            : e.message;
    throw error(STATUS_BY_CODE[e.code] ?? 400, {
      message,
      code: e.code,
      ...(e.details ? { details: e.details } : {}),
    });
  }
  throw e;
}
