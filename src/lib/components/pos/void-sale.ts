/** What the void dialog asks about one sale, and the request each answer becomes. */

export type MoneyOutcome = 'returned' | 'credit' | 'kept' | 'never_arrived';
export type ArrivedOutcome = Exclude<MoneyOutcome, 'never_arrived'>;

export interface SalePayment {
  id: string;
  /** Label of the method the money sits in now. */
  method: string;
  amount: number;
  /** Client credit: the clinic's own money, it cannot fail to arrive. */
  storedValue: boolean;
}

export interface SaleFacts {
  id: string;
  humanId: string | null;
  currency: string;
  void: boolean;
  hasClient: boolean;
  payments: SalePayment[];
  /** A real SUNAT receipt that is accepted or on its way: the sale cannot be voided. */
  taxDocument: 'accepted' | 'pending' | null;
  /** What came in from outside, per method. `drawer` = cash handed over from the till. */
  money: { method: string; label: string; amount: number; drawer: boolean }[];
  /** Set when `money` shows more than really came from outside: only this is given back. */
  moneyOutside: number | null;
  /** The payments as shown, as one value. The server refuses the void when they changed. */
  paymentsRevision: string;
}

export interface MoneyAnswer {
  outcome: MoneyOutcome | null;
  /** Payment ids that never arrived, when the sale has several. */
  missing: string[];
  /** What happened to the payments that did arrive. */
  rest: ArrivedOutcome | null;
}

export interface VoidBody {
  refund: 'cash' | 'credit' | 'none';
  neverArrived?: string[];
  reason?: string;
  paymentsRevision: string;
}

type PaymentMeta = { kind?: string; correctionOf?: string; neverArrived?: unknown } | null;

/** The slice of `GET /api/pos/tickets/:id` the dialog reads. */
export interface TicketDetail {
  ticket: {
    id: string;
    humanId: string | null;
    currency: string;
    status: string;
    partyId: string | null;
  };
  payments: {
    id: string;
    method: string;
    amount: string | number;
    paidAt: string | Date;
    metadata: unknown;
  }[];
  methods: { id: string; label: string }[];
  /** The payments that used client credit, whatever their method means today. */
  usedCreditIds: string[];
  saleVoid: Pick<SaleFacts, 'taxDocument' | 'money' | 'moneyOutside' | 'paymentsRevision'>;
}

export function saleFacts(detail: TicketDetail): SaleFacts {
  const meta = (p: TicketDetail['payments'][number]) => p.metadata as PaymentMeta;
  const payments = detail.payments.flatMap((p) => {
    if (meta(p)?.kind === 'refund' || meta(p)?.kind === 'correction') return [];
    if (meta(p)?.neverArrived || Number(p.amount) === 0) return [];
    // Rows come oldest first: the last correction says where the money sits now.
    const moved = detail.payments.findLast(
      (c) => meta(c)?.correctionOf === p.id && Number(c.amount) > 0,
    );
    const id = moved?.method ?? p.method;
    return [
      {
        id: p.id,
        method: detail.methods.find((x) => x.id === id)?.label ?? id,
        amount: Number(p.amount),
        storedValue: detail.usedCreditIds.includes(p.id),
      },
    ];
  });
  const { taxDocument, money, moneyOutside, paymentsRevision } = detail.saleVoid;
  return {
    id: detail.ticket.id,
    humanId: detail.ticket.humanId,
    currency: detail.ticket.currency,
    void: detail.ticket.status === 'void',
    hasClient: !!detail.ticket.partyId,
    payments,
    taxDocument,
    money,
    moneyOutside,
    paymentsRevision,
  };
}

export const emptyAnswer = (): MoneyAnswer => ({ outcome: null, missing: [], rest: null });

/** Payments that can be the missing one. */
export const canBeMissing = (sale: SaleFacts) => sale.payments.filter((p) => !p.storedValue);

function missingIds(sale: SaleFacts, answer: MoneyAnswer): string[] {
  const candidates = canBeMissing(sale);
  return candidates.length === 1 ? [candidates[0].id] : answer.missing;
}

/** Some payments never arrived and others did: the others need an answer too. */
export function asksAboutRest(sale: SaleFacts, answer: MoneyAnswer): boolean {
  if (answer.outcome !== 'never_arrived') return false;
  const missing = missingIds(sale, answer).length;
  return missing > 0 && missing < sale.payments.length;
}

const REFUND = { returned: 'cash', credit: 'credit', kept: 'none' } as const;

/** The request for one sale, or null while the money question is unanswered. */
export function voidBody(sale: SaleFacts, answer: MoneyAnswer, reason = ''): VoidBody | null {
  const rest = {
    ...(reason.trim() ? { reason: reason.trim() } : {}),
    paymentsRevision: sale.paymentsRevision,
  };
  if (!sale.payments.length) return { refund: 'none', ...rest };
  if (!answer.outcome) return null;
  if (answer.outcome !== 'never_arrived') return { refund: REFUND[answer.outcome], ...rest };
  const neverArrived = missingIds(sale, answer);
  if (!neverArrived.length) return null;
  const others = asksAboutRest(sale, answer) ? answer.rest : 'kept';
  return others && { refund: REFUND[others], neverArrived, ...rest };
}
