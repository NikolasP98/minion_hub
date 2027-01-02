// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import SaleVoidDialog from './SaleVoidDialog.svelte';
import * as m from '$lib/paraglide/messages';

type Payment = { id: string; method: string; amount: string; metadata?: object };
const isCredit = (p: Payment) => p.method === 'credit';
const sale = (
  payments: Payment[],
  over: Record<string, unknown> = {},
  usedCreditIds = payments.filter(isCredit).map((p) => p.id),
) => ({
  ticket: {
    id: 't1',
    humanId: 'POS-1',
    currency: 'PEN',
    status: 'submitted',
    partyId: 'party-1',
    ...over,
  },
  payments: payments.map((p) => ({ paidAt: '2026-12-01T15:00:00Z', metadata: {}, ...p })),
  saleVoid: {
    taxDocument: null as 'accepted' | 'pending' | null,
    money: [] as object[],
    moneyOutside: null,
    paymentsRevision: 'r1',
  },
  methods: [
    { id: 'plin', label: 'Plin' },
    { id: 'card', label: 'Card' },
    { id: 'credit', label: 'Credit' },
  ],
  usedCreditIds,
});
const PLIN = { id: 'p1', method: 'plin', amount: '100.00' };
const CARD = { id: 'p2', method: 'card', amount: '40.00' };
const CREDIT = { id: 'p3', method: 'credit', amount: '100.00' };

const TILL = { purpose: 'till', paymentsRevision: 'r1' };

let detail: ReturnType<typeof sale>;
let answer: () => Response | Promise<Response>;
const load = async (_url: string, init?: RequestInit) =>
  init?.method === 'POST' ? answer() : Response.json(detail);
const fetchMock = vi.fn(load);
const sent = () =>
  fetchMock.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init!.body)));

beforeEach(() => {
  answer = () => Response.json({ ok: true, ticket: { id: 't1' } });
  fetchMock.mockImplementation(load);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const onvoided = vi.fn();
const openDialog = async (
  payments: Payment[],
  over: Record<string, unknown> = {},
  usedCreditIds?: string[],
) => {
  detail = sale(payments, over, usedCreditIds);
  const view = render(SaleVoidDialog, {
    open: true,
    tickets: [{ id: 't1' }],
    purpose: 'till',
    onvoided,
  });
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  if (payments.length) await screen.findByText(m.pos_void_money_question());
  return view;
};
const pick = (label: string, at = 0) =>
  fireEvent.click(screen.getAllByLabelText(new RegExp(label))[at]);
const confirm = () => fireEvent.click(screen.getByRole('button', { name: m.pos_void_action() }));
const alertText = () => screen.getByRole('alert').textContent;

it('explains before confirmation that the full sale is voided and the visit stays missed', async () => {
  detail = sale([PLIN]);
  render(SaleVoidDialog, {
    open: true,
    tickets: [{ id: 't1' }],
    purpose: 'appointment',
    bookingId: 'booking-1',
    preserveMissedVisit: true,
    onvoided,
  });
  expect(await screen.findByText(m.pos_appt_void_missed_message())).toBeTruthy();
  expect(sent()).toEqual([]);
  await screen.findByText(m.pos_void_money_question());
  await pick(m.pos_void_kept());
  await confirm();
  await waitFor(() => expect(onvoided).toHaveBeenCalledTimes(1));
  expect(sent()).toEqual([{
    purpose: 'appointment',
    bookingId: 'booking-1',
    preserveMissedVisit: true,
    paymentsRevision: 'r1',
    refund: 'none',
  }]);
});

it('asks what happened to the money, with nothing chosen for the user', async () => {
  await openDialog([PLIN]);
  expect(screen.getAllByRole('radio').some((r) => (r as HTMLInputElement).checked)).toBe(false);
  await confirm();
  await waitFor(() => expect(alertText()).toBe(m.pos_void_err_choose()));
  expect(sent()).toEqual([]);
});

it.each([
  [m.pos_void_returned(), { refund: 'cash' }],
  [m.pos_void_credit(), { refund: 'credit' }],
  [m.pos_void_kept(), { refund: 'none' }],
  [m.pos_void_never_arrived(), { refund: 'none', neverArrived: ['p1'] }],
])('%s', async (label, body) => {
  await openDialog([PLIN]);
  await pick(label);
  await confirm();
  await waitFor(() => expect(onvoided).toHaveBeenCalledWith([{ id: 't1' }]));
  expect(sent()).toEqual([{ ...body, ...TILL }]);
});

it('a sale with no money asks nothing', async () => {
  await openDialog([]);
  expect(screen.queryByRole('radio')).toBeNull();
  await confirm();
  await waitFor(() => expect(sent()).toEqual([{ refund: 'none', ...TILL }]));
});

it('mixed payment: names the one that never arrived and asks about the rest', async () => {
  await openDialog([PLIN, CARD]);
  await pick(m.pos_void_never_arrived());
  await confirm();
  await waitFor(() => expect(alertText()).toBe(m.pos_void_err_choose()));
  await fireEvent.click(screen.getByRole('checkbox', { name: /Plin/ }));
  await confirm();
  await waitFor(() => expect(alertText()).toBe(m.pos_void_err_choose()));
  expect(sent()).toEqual([]);
  await pick(m.pos_void_returned(), 1);
  await fireEvent.input(screen.getByLabelText(m.pos_void_reason()), {
    target: { value: ' not in the bank ' },
  });
  await confirm();
  await waitFor(() =>
    expect(sent()).toEqual([
      { refund: 'cash', neverArrived: ['p1'], reason: 'not in the bank', ...TILL },
    ]),
  );
});

it('client credit is never offered as the missing payment', async () => {
  await openDialog([CREDIT]);
  expect(screen.queryByLabelText(new RegExp(m.pos_void_never_arrived()))).toBeNull();
});

it.each([
  ['an outside payment whose method became client credit', CREDIT, [], true],
  ['client credit whose method became outside money', PLIN, ['p1'], false],
])('%s: the server says whether it can be missing', async (_, payment, usedCreditIds, offered) => {
  await openDialog([payment], {}, usedCreditIds);
  expect(!!screen.queryByLabelText(new RegExp(m.pos_void_never_arrived()))).toBe(offered);
  expect(!!screen.queryByText(m.pos_void_credit_hint())).toBe(!offered);
});

it('without a client, credit cannot be chosen and the dialog says why', async () => {
  await openDialog([PLIN], { partyId: null });
  expect(
    (screen.getByLabelText(new RegExp(m.pos_void_credit())) as HTMLInputElement).disabled,
  ).toBe(true);
  expect(screen.getByText(m.pos_void_credit_no_client())).toBeTruthy();
});

it.each([
  ['accepted', m.pos_sale_void_err_document()],
  ['pending', m.pos_sale_void_err_pending()],
] as const)('a real receipt (%s) is said at once and nothing can be sent', async (status, text) => {
  detail = sale([PLIN]);
  detail.saleVoid.taxDocument = status;
  render(SaleVoidDialog, { open: true, tickets: [{ id: 't1' }], purpose: 'till', onvoided });
  await waitFor(() => expect(alertText()?.trim()).toBe(text));
  expect(screen.queryByRole('radio')).toBeNull();
  const action = screen.getByRole('button', { name: m.pos_void_action() }) as HTMLButtonElement;
  expect(action.disabled).toBe(true);
});

it('payments changed meanwhile: shows the new ones, asks again and sends what is shown now', async () => {
  answer = () => {
    detail = sale([CARD]);
    detail.saleVoid.paymentsRevision = 'r2';
    return Response.json({ code: 'payments_changed' }, { status: 409 });
  };
  await openDialog([PLIN]);
  await pick(m.pos_void_returned());
  await confirm();
  await waitFor(() => expect(alertText()).toBe(m.pos_sale_void_err_payments()));
  expect(screen.queryByRole('radio', { checked: true })).toBeNull();
  await screen.findByText(/Card/);
  answer = () => Response.json({ ok: true, ticket: { id: 't1' } });
  await pick(m.pos_void_kept());
  await confirm();
  await waitFor(() => expect(onvoided).toHaveBeenCalled());
  expect(sent().map((body) => body.paymentsRevision)).toEqual(['r1', 'r2']);
});

it('the agenda sends nothing until the person confirms, then the visit with every sale of it', async () => {
  fetchMock.mockImplementation(async (url, init) =>
    init?.method === 'POST' ? answer() : Response.json(sale([], { id: url.split('/').at(-1) })),
  );
  const bookingId = '11111111-1111-4111-8111-111111111111';
  render(SaleVoidDialog, {
    open: true,
    tickets: [{ id: 't1' }, { id: 't2' }],
    purpose: 'appointment',
    bookingId,
    title: m.pos_appt_cancel_paid_title(),
    confirmLabel: m.pos_appt_cancel_paid_confirm(),
    onvoided,
  });
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(sent()).toEqual([]);
  await fireEvent.click(screen.getByRole('button', { name: m.pos_appt_cancel_paid_confirm() }));
  await waitFor(() => expect(onvoided).toHaveBeenCalledTimes(1));
  const body = { refund: 'none', paymentsRevision: 'r1', purpose: 'appointment', bookingId };
  expect(sent()).toEqual([body, body]);
});

it.each([
  ['all credit', [CREDIT], true],
  ['part credit', [PLIN, CREDIT], true],
  ['no credit', [PLIN, CARD], false],
])('%s: says that credit used always goes back to the balance', async (_, payments, shown) => {
  await openDialog(payments);
  expect(!!screen.queryByText(m.pos_void_credit_hint())).toBe(shown);
});

it('a failed void stays open, says why and can be tried again', async () => {
  answer = () => {
    throw new TypeError('network down');
  };
  await openDialog([PLIN]);
  await pick(m.pos_void_kept());
  await confirm();
  await waitFor(() => expect(alertText()).toBe(m.pos_void_err_generic()));
  answer = () => Response.json({ code: 'no_open_shift' }, { status: 409 });
  await confirm();
  await waitFor(() => expect(alertText()).toBe(m.pos_appt_cancel_paid_no_shift()));
  expect(onvoided).not.toHaveBeenCalled();
});

it('a sale voided elsewhere is not voided again', async () => {
  answer = () => {
    detail = sale([PLIN], { status: 'void' });
    return Response.json({ code: 'already_void' }, { status: 409 });
  };
  await openDialog([PLIN]);
  await pick(m.pos_void_never_arrived());
  await confirm();
  await waitFor(() => expect(alertText()).toBe(m.pos_void_err_already()));
  expect(onvoided).not.toHaveBeenCalled();
  await confirm();
  await waitFor(() => expect(onvoided).toHaveBeenCalledWith([]));
  expect(sent()).toHaveLength(1);
});
