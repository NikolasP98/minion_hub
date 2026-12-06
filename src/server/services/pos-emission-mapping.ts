import type { EmissionDocType, EmissionInvoice, EmissionLine } from '$server/finance/emission';
// Relative on purpose: this module must load under plain `bun run` (see below).
import { instantDateKey } from '../../lib/time/zoned';

/**
 * Ticket -> EmissionInvoice mapping (spec 2026-08-14-pos-shadow-emission-spec
 * .md §3), pure and dependency-free on purpose: NO `$env`/`$server/db`/
 * `@vercel/functions` imports here, so `scripts/shadow-emit-test.ts` can
 * import it directly with plain `bun run` (no SvelteKit runtime, no virtual
 * `$env/*` modules to resolve). `pos-emission.service.ts` re-exports
 * everything from this module for the orchestration side.
 */

// ---- ticket -> EmissionInvoice mapping ----

/** The minimal shape of a customer's fiscal document, sourced from `parties`
 *  (`docType` there is free text — 'DNI'/'RUC'/'CE'/… — not the SUNAT catalog
 *  code; this module is the ONLY place that converts one to the other). */
export interface PartyDocInfo {
  docType: string | null;
  docNumber: string | null;
  name: string | null;
}

/**
 * docType decision (spec §3): '01' factura iff the customer's document is a
 * RUC, else the org's configured default ('03' boleta, `'01'` usable too if
 * an org ever configures it that way). Exported so the orchestrator can
 * resolve it ONCE, before allocateNumber needs it — `ticketToEmission` calls
 * this same function, so the two never drift apart.
 */
export function resolveEmissionDocType(
  customer: PartyDocInfo | null,
  docTypeDefault: EmissionDocType,
): EmissionDocType {
  return customer?.docType?.toUpperCase() === 'RUC' ? '01' : docTypeDefault;
}

const ANONYMOUS_CONSUMER = { docType: '1' as const, docNumber: '00000000', name: 'CLIENTE VARIOS' };

/** Legally valid below S/700 boleta convention (spec §3). At/above 700 with no
 *  document this function still returns a client (never blocks checkout) —
 *  the caller flags the resulting emission row `docRequired` instead. */
function resolveClient(customer: PartyDocInfo | null): EmissionInvoice['client'] {
  if (!customer?.docNumber) return ANONYMOUS_CONSUMER;
  const isRuc = customer.docType?.toUpperCase() === 'RUC';
  return {
    docType: isRuc ? '6' : '1',
    docNumber: customer.docNumber,
    name: customer.name ?? (isRuc ? customer.docNumber : ANONYMOUS_CONSUMER.name),
  };
}

export interface TicketEmissionLine {
  description: string;
  qty: string | number;
  total: string | number;
}

export interface TicketEmissionTotals {
  subtotal: string | number;
  total: string | number;
  /** When the sale was made. Its local day is the document's issue date. */
  submittedAt: Date;
}

export interface EmitterConfig {
  ruc: string;
  razonSocial: string;
  ubigeo?: string;
  address?: string;
}

/** Minimal shape `ticketToEmission` needs from `PosSettings` — avoids pulling
 *  in the full pos.service.ts type graph. */
export interface EmissionSettingsInput {
  emission: { docTypeDefault: EmissionDocType };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Ticket -> EmissionInvoice (spec §3). Lines map 1:1; a ticket-level discount
 * is folded proportionally into each line's effective unit price by scaling
 * every PERSISTED line total by `ticket.total / ticket.subtotal` — those line
 * totals are exactly what `submitTicket`/`computeTicketTotals` wrote, so this
 * reuses the authoritative numbers instead of recomputing discount math.
 * `unitPriceInclTax` is IGV-inclusive; the emission library derives IGV from
 * it (`quantity * unitPriceInclTax`, see ubl.ts computeTotals) — never pass a
 * separately-discounted amount here, it would double-apply the discount.
 * `igvRate` is a FRACTION and arrives already normalized/validated by
 * `resolveIgvRate` (`$server/finance/tax`) — resolved by the caller rather
 * than read here so this module stays pure (no db/$env), which is what lets
 * `scripts/shadow-emit-test.ts` import it under plain `bun run`.
 */
export function ticketToEmission(
  ticket: TicketEmissionTotals,
  lines: TicketEmissionLine[],
  customer: PartyDocInfo | null,
  settings: EmissionSettingsInput,
  allocation: { serie: string; correlativo: number },
  emitter: EmitterConfig,
  igvRate: number,
  /** The org's IANA time zone (`fin_settings.timezone`), which defines its calendar day. */
  timeZone: string,
): { invoice: EmissionInvoice; docRequired: boolean } {
  const docType = resolveEmissionDocType(customer, settings.emission.docTypeDefault);
  const client = resolveClient(customer);

  const total = Number(ticket.total);
  const subtotal = Number(ticket.subtotal);
  const ratio = subtotal > 0 ? total / subtotal : 1;
  // A 0-value line (price-0 control, 100% discount) has no valid IGV tributo:
  // SUNAT rejects the whole document (soap-env:Client.3105). It adds nothing to
  // the totals, so it is not declared (spec 148 S2). Decided on the PERSISTED line
  // total, never on a recomputed one.
  // TODO(handoff): accountant to confirm whether a 100%-discounted PRODUCT must be
  // declared as a free transfer (tributo 9996 at list price) instead. Ledger:
  // minion-meta specs/148-caja-automatica (slice 2, TO-BE 5).
  const emissionLines: EmissionLine[] = lines
    .filter((l) => Number(l.total) !== 0)
    .map((l) => {
      const qty = Number(l.qty);
      const adjustedTotal = Number(l.total) * ratio;
      return {
        description: l.description,
        quantity: qty,
        unitPriceInclTax: qty > 0 ? round2(adjustedTotal / qty) : 0,
      };
    });

  const invoice: EmissionInvoice = {
    docType,
    serie: allocation.serie,
    correlativo: String(allocation.correlativo),
    // The sale's local day, not the send time: a ticket is usually sent after
    // the shift closes (at local midnight in auto mode, or by a later re-send).
    issueDate: instantDateKey(ticket.submittedAt, timeZone),
    currency: 'PEN',
    igvRate,
    emitter,
    client,
    lines: emissionLines,
  };

  // "Never block checkout" (spec §3) — docRequired is a data-quality FLAG on
  // the emission row, not a validation failure.
  const docRequired = total >= 700 && client.docType === '1' && client.docNumber === '00000000';
  return { invoice, docRequired };
}
