import { describe, expect, it } from 'vitest';
import { reconcileHistory } from './bp-cutover-preflight';
import { uuid5 } from './bp-import';

const saleTicket = uuid5('ticket:venta:1');
const installmentTicket = uuid5('ticket:pago:2');
const planId = uuid5('plan:venta:2');

const source = {
  sales: [
    { id: '1', cents: '1000' },
    { id: '2', cents: '1200' },
  ],
  payments: [
    { id: '1', saleId: '1', cents: '1000' },
    { id: '2', saleId: '2', cents: '700' },
  ],
  allocations: [
    { paymentId: '1', lineId: '13', saleId: '1', cents: '300', sameSale: true },
    { paymentId: '1', lineId: '14', saleId: '1', cents: '700', sameSale: true },
    { paymentId: '2', lineId: '99', saleId: '2', cents: '700', sameSale: true },
  ],
};
const target = {
  tickets: [
    { id: saleTicket, saleId: '1', cents: '1000', postedStock: false, linkedInvoice: false },
    { id: installmentTicket, saleId: '2', cents: '700', postedStock: false, linkedInvoice: false },
  ],
  payments: [
    { id: uuid5('payment:pago:1'), ticketId: saleTicket, cents: '1000' },
    { id: uuid5('payment:pago:2'), ticketId: installmentTicket, cents: '700' },
  ],
  lines: [
    { id: uuid5('line:detalle_venta:13'), ticketId: saleTicket, planId: null },
    { id: uuid5('line:detalle_venta:14'), ticketId: saleTicket, planId: null },
    { id: uuid5('line:pago:2'), ticketId: installmentTicket, planId },
  ],
  plans: [{ id: planId, cents: '1200' }],
};

describe('clinic import preflight', () => {
  it('reconciles a split sale and keeps an installment allocation identified by the source line', () => {
    const first = reconcileHistory(source, target);
    expect(first).toEqual(reconcileHistory(source, target));
    expect(first).toMatchObject({
      reconciledSales: 2,
      paymentMismatches: 0,
      allocatedPaymentMismatches: 0,
      allocationCandidates: { ticketLine: 2, sourceLineOnPlan: 1, missingPayment: 0, conflict: 0 },
    });
  });

  it('counts missing payments and contradictory source links without routing them to a line', () => {
    const result = reconcileHistory(
      {
        ...source,
        allocations: [
          { ...source.allocations[0]!, sameSale: false },
          ...source.allocations.slice(1),
        ],
      },
      { ...target, payments: target.payments.slice(0, 1) },
    );
    expect(result).toMatchObject({
      reconciledSales: 1,
      paymentMismatches: 1,
      allocatedPaymentMismatches: 1,
      allocationCandidates: { ticketLine: 1, sourceLineOnPlan: 0, missingPayment: 1, conflict: 1 },
    });
  });

  it('reports a differing amount without exposing either amount in the result', () => {
    const changed = structuredClone(target);
    changed.payments[0]!.cents = '1001';
    const result = reconcileHistory(source, changed);
    expect(result).toMatchObject({
      reconciledSales: 1,
      paymentMismatches: 1,
      allocatedPaymentMismatches: 1,
    });
    expect(JSON.stringify(result)).not.toMatch(/1000|1001/);
  });
});
