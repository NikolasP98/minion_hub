// Dummy POS sale ticket: invented lines, payments and a SUNAT document. Never real customer data.
import type { Granted } from '$lib/permissions';
import type { PageData } from '../../../../routes/(app)/pos/tickets/[id]/$types';

type TicketData = Granted<PageData['pos']>;

const at = new Date('2026-12-04T15:30:00Z');

const line = (id: string, description: string, unitPrice: string, bookingId: string | null) => ({
  id,
  ticketId: 't-demo-1',
  kind: bookingId ? 'service' : 'product',
  description,
  qty: '1',
  unitPrice,
  discount: '0',
  total: unitPrice,
  bookingId,
  productId: null,
  finProductId: null,
  planId: null,
  redemptionId: null,
});

/** Three lines, two payments and one document: tall enough that the Totals card
 *  overlapped Payments on a phone before the ticket page fix. */
export const ticketData = {
  ticket: {
    id: 't-demo-1',
    humanId: 'POS-2026-00042',
    status: 'submitted',
    currency: 'PEN',
    subtotal: '1029.00',
    discount: '0',
    total: '1029.00',
    customerName: 'Lucía Ferrand',
    crmContactId: null,
    partyId: null,
    note: null,
    stockEntryId: null,
    stockWarning: false,
    invoiceProviderRef: null,
    submittedAt: at,
  },
  lines: [
    line('l-1', 'Botulinum toxin, one zone', '650.00', 'bk-demo-1'),
    line('l-2', 'Hydrafacial', '350.00', 'bk-demo-2'),
    { ...line('l-3', 'Sunscreen SPF 50, 50 ml', '29.00', null), finProductId: 'fp-spf50' },
  ],
  payments: [
    {
      id: 'p-1',
      ticketId: 't-demo-1',
      method: 'card',
      amount: '700.00',
      tendered: '700.00',
      paidAt: at,
      metadata: null,
    },
    {
      id: 'p-2',
      ticketId: 't-demo-1',
      method: 'cash',
      amount: '329.00',
      tendered: '400.00',
      paidAt: at,
      metadata: null,
    },
  ],
  creditPaymentIds: [],
  usedCreditIds: [],
  emissions: [
    {
      id: 'e-1',
      docType: 'boleta',
      environment: 'beta',
      serie: 'B999',
      correlativo: 42,
      status: 'accepted',
    },
  ],
  createdByName: 'Inés Robles',
  invoiceId: null,
  shiftStatus: 'open',
  periodLocked: false,
  methods: [
    { id: 'cash', label: 'Efectivo', storeCredit: false },
    { id: 'card', label: 'Tarjeta', storeCredit: false },
  ],
  emissionMode: 'shadow',
  voidedByName: null,
  saleVoid: {
    windowDays: 7,
    lastDay: '2026-09-17',
    tooOld: false,
    inFuture: false,
    taxDocument: null,
    money: [{ method: 'cash', label: 'Efectivo', amount: 329, drawer: true }],
    creditUsed: 0,
    moneyOutside: null,
    paymentsRevision: 'r1',
    appointments: [],
  },
} as unknown as TicketData;
