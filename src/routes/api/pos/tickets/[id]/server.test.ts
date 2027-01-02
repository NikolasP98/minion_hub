import { expect, it, vi } from 'vitest';
import { saleFacts, type TicketDetail } from '$lib/components/pos/void-sale';

const payment = (id: string, method: string, metadata: object = {}) => ({
  id,
  method,
  amount: '50.00',
  metadata,
});
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: () => Promise.resolve({ db: {}, tenantId: 'org-1' }),
}));
vi.mock('$server/services/modules.service', () => ({
  isModuleEnabled: () => Promise.resolve(true),
}));
vi.mock('$server/services/pos/credit-payments', async (original) => ({
  ...(await original<object>()),
  creditSpent: () => Promise.resolve(5000n),
}));
vi.mock('$server/services/pos/sale-void', () => ({
  getSaleVoid: () => Promise.resolve({ paymentsRevision: 'seen' }),
}));
vi.mock('$server/services/pos.service', () => ({
  getTicket: () =>
    Promise.resolve({
      ticket: { id: 't1', status: 'submitted' },
      emissions: [],
      payments: [payment('p-credit', 'saldo', { paidWithCredit: true }), payment('p-plin', 'plin')],
    }),
  // Settings swapped after the sale: Plin is client credit now and `saldo` is not.
  getPosSettings: () =>
    Promise.resolve({
      methods: [
        { id: 'saldo', label: 'Saldo', drawsOnCredit: false },
        { id: 'plin', label: 'Plin', drawsOnCredit: true },
      ],
    }),
}));
import { GET } from './+server';

it('GET /api/pos/tickets/:id tells the void dialog which payment used client credit', async () => {
  const res = await GET({
    locals: {},
    params: { id: 't1' },
    url: new URL('http://localhost/api/pos/tickets/t1'),
  } as unknown as Parameters<typeof GET>[0]);
  const { payments, paymentsRevision } = saleFacts((await res.json()) as TicketDetail);
  expect(paymentsRevision).toBe('seen'); // what the dialog sends back
  expect(payments.map((p) => [p.method, p.storedValue])).toEqual([
    ['Saldo', true],
    ['Plin', false],
  ]);
});
