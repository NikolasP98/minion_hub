// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import Ticket from './PageBody.svelte';
import * as m from '$lib/paraglide/messages';

vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('$app/state', () => ({
  page: {
    url: new URL('http://localhost/pos/tickets/t1'),
    params: {},
    route: { id: '/(app)/pos/tickets/[id]' },
    state: {},
    data: { user: { id: 'actor-a' }, activeOrgId: 'org-a', permissions: { permissions: [] } },
  },
}));
vi.mock('$app/navigation', () => ({
  invalidate: vi.fn(async () => {}),
  goto: vi.fn(),
  afterNavigate: vi.fn(),
}));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true, canViewPath: () => true }));

const payment = (id: string, method: string) => ({
  id,
  method,
  amount: '50.00',
  tendered: null,
  paidAt: new Date('2026-11-14T15:00:00Z'),
  metadata: {},
});
type Data = ComponentProps<typeof Ticket>['data'];
const data = (patch: object) =>
  ({
    ticket: {
      id: 't1',
      humanId: 'POS-1',
      status: 'submitted',
      currency: 'PEN',
      submittedAt: new Date('2026-11-14T15:00:00Z'),
      stockWarning: null,
      invoiceProviderRef: null,
      subtotal: '100.00',
      total: '100.00',
      customerName: 'Client',
    },
    lines: [],
    payments: [payment('p-cash', 'cash')],
    creditPaymentIds: [],
    usedCreditIds: [],
    emissions: [],
    methods: [
      { id: 'saldo', label: 'Store credit', storeCredit: true },
      { id: 'cash', label: 'Cash', storeCredit: false },
      { id: 'card', label: 'Card', storeCredit: false },
    ],
    saleVoid: { money: [], appointments: [], creditUsed: 0, paymentsRevision: 'r1' },
    shiftStatus: 'open',
    periodLocked: false,
    emissionMode: 'off',
    createdByName: null,
    invoiceId: null,
    ...patch,
  }) as unknown as Data;
const changeButtons = () => screen.queryAllByRole('button', { name: m.pos_tender_change() });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows store credit as impossible, says why, and still changes cash to card', async () => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetchMock);
  render(Ticket, { data: data({}) });
  expect(screen.queryByText(m.pos_tender_store_credit())).toBeNull();
  await fireEvent.click(changeButtons()[0]);
  const select = screen.getByLabelText<HTMLSelectElement>(m.pos_tender_new_method());
  const options = within(select).getAllByRole<HTMLOptionElement>('option', { hidden: true });
  expect(options.map((o) => [o.textContent?.trim(), o.disabled])).toEqual([
    ['Store credit', true],
    ['Card', false],
  ]);
  expect(select.value).toBe('card');
  screen.getByText(m.pos_tender_store_credit());
  await fireEvent.click(screen.getByRole('button', { name: m.pos_tender_save() }));
  const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
  expect(patch?.[0]).toBe('/api/pos/tickets/t1/payments/p-cash');
  expect(JSON.parse(String(patch?.[1]?.body))).toMatchObject({ method: 'card' });
});

it('offers no change on a payment with store credit, and says why', () => {
  render(Ticket, {
    data: data({
      payments: [payment('p-credit', 'saldo'), payment('p-cash', 'cash')],
      creditPaymentIds: ['p-credit'],
    }),
  });
  expect(changeButtons()).toHaveLength(1);
  screen.getByText(m.pos_tender_store_credit());
});

it('offers "never arrived" by what the payment used, not by its method today', async () => {
  const missing = () => screen.queryAllByRole('button', { name: m.pos_never_arrived_action() });
  const view = (usedCreditIds: string[]) => ({
    data: data({
      ticket: { ...data({}).ticket, status: 'void' },
      payments: [payment('p-outside', 'saldo')], // `saldo` is store credit today
      usedCreditIds,
    }),
  });
  const { rerender } = render(Ticket, view([]));
  expect(missing()).toHaveLength(1);
  await rerender(view(['p-outside']));
  expect(missing()).toHaveLength(0);
});

it('says nothing about store credit when no method uses it', async () => {
  render(Ticket, {
    data: data({
      methods: [
        { id: 'cash', label: 'Cash', storeCredit: false },
        { id: 'card', label: 'Card', storeCredit: false },
      ],
    }),
  });
  await fireEvent.click(changeButtons()[0]);
  expect(screen.queryByText(m.pos_tender_store_credit())).toBeNull();
});

it('explains a refusal from the server in plain words', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ error: 'x', code: 'store_credit_change' }, { status: 409 })),
  );
  render(Ticket, { data: data({}) });
  await fireEvent.click(changeButtons()[0]);
  await fireEvent.click(screen.getByRole('button', { name: m.pos_tender_save() }));
  expect((await screen.findByRole('alert')).textContent).toBe(m.pos_tender_store_credit());
});
