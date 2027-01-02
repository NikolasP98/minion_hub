import * as m from '$lib/paraglide/messages';
import type { SaleStockWarning } from './stock-shortage';

export interface PosTicketRequest {
  lines: Array<{
    kind: 'service' | 'product';
    finProductId: string | null;
    bookingId: string | null;
    bookingServiceChange?: { fromProductId: string };
    description: string;
    qty: number;
    unitPrice: number;
    discount: number;
    planId: string | null;
    planRemaining?: number;
    redemptionId: string | null;
  }>;
  payments: Array<{ method: string; amount: number; tendered: number | null }>;
  partyId: string | null;
  customerName: string | null;
  allowNegativeStock: boolean;
  /** Same id for the same request: a repeat returns the first ticket (spec 116 FR-015). */
  ticketId?: string;
}

export interface TicketAttempt {
  fingerprint: string;
  id: string;
}

/** The id a charge sends (spec 116 FR-016): the same request keeps its id, any
 *  change to lines, payments or customer mints a new one. The charge-anyway
 *  flag is left out, so that retry replays instead of selling twice. */
export function ticketAttemptFor(
  previous: TicketAttempt | null,
  request: PosTicketRequest,
  mint: () => string = () => crypto.randomUUID(),
): TicketAttempt {
  const { allowNegativeStock: _override, ticketId: _id, ...intent } = request;
  const fingerprint = JSON.stringify(intent);
  return previous?.fingerprint === fingerprint ? previous : { fingerprint, id: mint() };
}

export interface PosTicketResult {
  ok: true;
  ticket: { id: string; humanId: string | null };
  stockWarning: SaleStockWarning | null;
}

export class PosTicketRejected extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly items: Array<{ itemName: string; requested: number; available: number }>;

  constructor(
    status: number,
    detail: string,
    code: string | null,
    items: Array<{ itemName: string; requested: number; available: number }>,
  ) {
    super(detail);
    this.name = 'PosTicketRejected';
    this.status = status;
    this.code = code;
    this.items = items;
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stockItems(value: unknown): NonNullable<SaleStockWarning['items']> {
  return Array.isArray(value)
    ? value.flatMap((candidate) => {
        const item = object(candidate);
        return item &&
          typeof item.itemName === 'string' &&
          typeof item.requested === 'number' &&
          typeof item.available === 'number'
          ? [
              {
                itemName: item.itemName,
                requested: item.requested,
                available: item.available,
                ...(typeof item.deducted === 'number' ? { deducted: item.deducted } : {}),
              },
            ]
          : [];
      })
    : [];
}

function rejection(body: unknown, status: number): PosTicketRejected {
  const value = object(body);
  const code = typeof value?.code === 'string' ? value.code : null;
  const detail =
    code === 'plan_overpayment'
      ? m.pos_plan_overpayment_err()
      : code === 'plan_settled'
        ? m.pos_plan_charge_settled_err()
        : code === 'plan_balance_changed'
          ? m.pos_plan_balance_changed_err()
          : typeof value?.error === 'string'
            ? value.error
            : `Failed (${status})`;
  return new PosTicketRejected(status, detail, code, stockItems(value?.items));
}

export async function submitPosTicket(options: {
  request: PosTicketRequest;
  paymentPolicyRevision: string;
  fetcher?: typeof fetch;
}): Promise<PosTicketResult> {
  if (!/^[0-9a-f]{64}$/.test(options.paymentPolicyRevision)) {
    throw new TypeError('payment policy revision is unavailable');
  }
  const response = await (options.fetcher ?? fetch)('/api/pos/tickets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...options.request,
      paymentPolicyRevision: options.paymentPolicyRevision,
    }),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    if (!response.ok) throw rejection(null, response.status);
    throw new Error('Ticket response is invalid.');
  }
  if (!response.ok) throw rejection(body, response.status);
  const value = object(body);
  const ticket = object(value?.ticket);
  const warning = value?.stockWarning === null ? null : object(value?.stockWarning);
  if (
    value?.ok !== true ||
    !ticket ||
    typeof ticket.id !== 'string' ||
    !(ticket.humanId === null || typeof ticket.humanId === 'string') ||
    !(warning === null || typeof warning?.message === 'string')
  ) {
    throw new Error('Ticket response is invalid.');
  }
  return {
    ok: true,
    ticket: { id: ticket.id, humanId: ticket.humanId },
    stockWarning:
      warning === null
        ? null
        : {
            message: warning.message as string,
            ...(typeof warning.entryId === 'string' ? { entryId: warning.entryId } : {}),
            items: stockItems(warning.items),
          },
  };
}
