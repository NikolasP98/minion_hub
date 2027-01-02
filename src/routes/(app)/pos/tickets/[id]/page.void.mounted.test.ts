// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { assertPattern } from '$lib/a11y/assert-pattern';
import * as m from '$lib/paraglide/messages';
import { formatDate } from '$lib/utils/format';
import Ticket from './PageBody.svelte';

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
const invalidate = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$app/navigation', () => ({ invalidate, goto: vi.fn(), afterNavigate: vi.fn() }));
const rights = vi.hoisted(() => ({ pos: new Set<string>() }));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: (_module: string, action: string) => rights.pos.has(action),
  canViewPath: () => true,
}));

type Data = ComponentProps<typeof Ticket>['data'];
const saleVoid = {
  windowDays: 7,
  lastDay: '2026-12-08',
  tooOld: false,
  inFuture: false,
  taxDocument: null as 'accepted' | 'pending' | null,
  money: [
    { method: 'cash', label: 'Cash', amount: 30, drawer: true },
    { method: 'card', label: 'Card', amount: 70, drawer: false },
  ],
  creditUsed: 0,
  moneyOutside: null as number | null,
  paymentsRevision: 'r1',
  appointments: [] as { id: string; status: string; start: Date }[],
};
function page(
  over: {
    ticket?: Record<string, unknown>;
    saleVoid?: Partial<typeof saleVoid>;
  } & Record<string, unknown> = {},
) {
  return {
    lines: [],
    payments: [
      { id: 'p1', method: 'cash', amount: '30.00', paidAt: '2026-12-01T15:00:00Z', metadata: {} },
      { id: 'p2', method: 'card', amount: '70.00', paidAt: '2026-12-01T15:00:00Z', metadata: {} },
    ],
    usedCreditIds: [],
    creditPaymentIds: [],
    moneyReturned: false,
    emissions: [],
    methods: [
      { id: 'cash', label: 'Cash' },
      { id: 'card', label: 'Card' },
    ],
    shiftStatus: 'open',
    periodLocked: false,
    emissionMode: 'off',
    createdByName: null,
    invoiceId: null,
    voidedByName: null,
    ...over,
    ticket: {
      id: 't1',
      humanId: 'POS-1',
      status: 'submitted',
      currency: 'PEN',
      submittedAt: new Date('2026-12-01T15:00:00Z'),
      subtotal: '100.00',
      total: '100.00',
      partyId: 'party-1',
      customerName: 'Fixture client',
      metadata: null,
      ...over.ticket,
    },
    saleVoid: { ...saleVoid, ...over.saleVoid },
  } as unknown as Data;
}

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> =>
  Response.json({ ok: true }),
);
beforeEach(() => {
  rights.pos = new Set(['view', 'edit', 'manage']);
  fetchMock.mockClear();
  invalidate.mockReset();
  invalidate.mockResolvedValue(undefined);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const button = () => screen.queryByRole('button', { name: m.pos_sale_void_action() });
async function open(over?: Parameters<typeof page>[0]) {
  render(Ticket, { props: { data: page(over) } });
  await fireEvent.click(button()!);
  return within(await screen.findByRole('dialog'));
}
type Dialog = Awaited<ReturnType<typeof open>>;
const confirm = (d: Dialog) =>
  d.getByRole('button', { name: m.pos_sale_void_action() }) as HTMLButtonElement;
const reason = (d: Dialog) => d.getByRole('textbox', { name: /Reason/ });
const sent = (call = 0) => JSON.parse(String(fetchMock.mock.calls[call]![1]!.body));

describe('Void sale on the page of a sale', () => {
  it('shows the button only to people who may manage the till, and not on a voided sale', () => {
    rights.pos.delete('manage');
    render(Ticket, { props: { data: page() } });
    expect(button()).toBeNull();
    cleanup();
    rights.pos.add('manage');
    render(Ticket, { props: { data: page({ ticket: { status: 'void' } }) } });
    expect(button()).toBeNull();
  });

  it('asks for the refund and a reason, says what happens with cash and card, and sends both', async () => {
    const d = await open();
    expect(d.getByText(/Hand over from your till: Cash/)).toBeTruthy();
    expect(d.getByText(/Card .*a card is refunded on the card terminal/)).toBeTruthy();
    expect(confirm(d).disabled).toBe(true);
    await fireEvent.input(reason(d), { target: { value: '  By mistake ' } });
    expect(confirm(d).disabled).toBe(true); // the refund is never chosen for the person
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_returned()) }));
    await fireEvent.input(reason(d), { target: { value: '   ' } });
    expect(confirm(d).disabled).toBe(true);
    await fireEvent.input(reason(d), { target: { value: '  By mistake ' } });
    await fireEvent.click(confirm(d));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith('pos:ticket'));
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pos/tickets/t1/void');
    expect(invalidate).toHaveBeenCalledWith('pos:shift'); // the till banner above the page
    expect(sent()).toEqual({
      purpose: 'page',
      reason: 'By mistake',
      refund: 'cash',
      paymentsRevision: 'r1',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers store credit only when the sale has a client, also beside credit it spent', async () => {
    const credit = () =>
      screen.getByRole('radio', { name: new RegExp(m.pos_void_credit()) }) as HTMLInputElement;
    await open({ saleVoid: { creditUsed: 40 } });
    expect(credit().disabled).toBe(false);
    cleanup();
    const d = await open({ ticket: { partyId: null } });
    expect(credit().disabled).toBe(true);
    expect(d.getByText(m.pos_void_credit_no_client())).toBeTruthy();
  });

  it('old credit under another method: the dialog says how much came from outside', async () => {
    const d = await open({ saleVoid: { creditUsed: 40, moneyOutside: 60 } });
    const returned = d.getByRole('radio', {
      name: new RegExp(m.pos_void_returned()),
    }) as HTMLInputElement;
    expect(returned.disabled).toBe(false);
    expect(d.getByText(/Only .*60\.00 came from outside/)).toBeTruthy();
    expect(d.queryByText(/Hand over from your till/)).toBeNull();
  });

  it('a payment that never arrived goes out with the one reason', async () => {
    const d = await open();
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_never_arrived()) }));
    await fireEvent.input(reason(d), { target: { value: 'Not in the bank' } });
    expect(confirm(d).disabled).toBe(true); // which one, and what happened to the other
    await fireEvent.click(d.getByRole('checkbox', { name: /Card/ }));
    expect(confirm(d).disabled).toBe(true);
    await fireEvent.click(d.getAllByRole('radio', { name: new RegExp(m.pos_void_kept()) })[1]!);
    await fireEvent.click(confirm(d));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(sent()).toEqual({
      purpose: 'page',
      reason: 'Not in the bank',
      refund: 'none',
      neverArrived: ['p2'],
      paymentsRevision: 'r1',
    });
  });

  it('a sale paid only with store credit asks nothing about money and hands nothing back', async () => {
    const d = await open({ saleVoid: { money: [], creditUsed: 100 } });
    expect(d.queryAllByRole('radio')).toHaveLength(0);
    expect(d.getByText(/goes back to the client once/)).toBeTruthy();
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    await fireEvent.click(confirm(d));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(sent().refund).toBe('none');
  });

  it.each([
    ['a closed month', { periodLocked: true }, () => m.pos_swap_err_period()],
    [
      'a reconciled sale',
      { ticket: { invoiceProviderRef: 'F-1' } },
      () => m.pos_swap_err_reconciled(),
    ],
    [
      'a real document',
      { saleVoid: { taxDocument: 'accepted' as const, tooOld: true } },
      () => m.pos_sale_void_err_document(),
    ],
    [
      'a document without an answer',
      { saleVoid: { taxDocument: 'pending' as const } },
      () => m.pos_sale_void_err_pending(),
    ],
    [
      'a sale dated in the future',
      { saleVoid: { inFuture: true } },
      () =>
        m.pos_sale_void_err_future({
          date: formatDate(new Date('2026-12-01T15:00:00Z'), {
            dateStyle: 'long',
            timeStyle: 'short',
          }),
        }),
    ],
    [
      'a sale past its days',
      { saleVoid: { tooOld: true } },
      () => m.pos_sale_void_err_too_old({ date: 'December 8, 2026', days: 7 }),
    ],
  ])('says up front why %s cannot be voided', async (_name, over, text) => {
    const d = await open(over);
    expect(d.getByRole('alert').textContent).toBe(text());
    expect(d.queryByRole('button', { name: m.pos_sale_void_action() })).toBeNull();
    expect(d.queryByRole('textbox')).toBeNull();
  });

  it.each([
    ['no_open_shift', 409, () => m.pos_sale_void_err_no_shift()],
    ['package_in_use', 409, () => m.pos_rering_err_package()],
    ['payments_changed', 409, () => m.pos_sale_void_err_payments()],
    ['emission_pending', 409, () => m.pos_sale_void_err_pending()],
    ['already_void', 409, () => m.pos_sale_void_err_already()],
    ['void_too_old', 409, () => m.pos_sale_void_err_too_old_now()],
    ['', 403, () => m.pos_appt_cancel_paid_forbidden()],
    ['stock_busy', 503, () => m.busy_try_again()],
    ['', 500, () => m.pos_sale_void_err_unknown()],
  ])('explains the refusal %s (%i) and keeps the dialog open', async (code, status, text) => {
    fetchMock.mockResolvedValueOnce(Response.json({ code }, { status }));
    const d = await open();
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_kept()) }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    await fireEvent.click(confirm(d));
    expect(await d.findByText(text())).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const appointments = [
    { id: 'b-live', status: 'accepted', start: new Date('2026-12-10T15:00:00Z') },
    { id: 'b-done', status: 'completed', start: new Date('2026-12-01T15:00:00Z') },
  ];
  it('links the appointments of the sale and only voids the sale', async () => {
    const d = await open({ saleVoid: { appointments } });
    expect(d.getByText(m.pos_sale_void_appointment())).toBeTruthy();
    expect(d.getAllByRole('link')).toHaveLength(2);
    expect(d.queryByRole('checkbox')).toBeNull();
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_kept()) }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    await fireEvent.click(confirm(d));
    await waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual(['/api/pos/tickets/t1/void']);
  });

  it('after a changed payment shows the new amounts and asks for the choice again', async () => {
    const view = render(Ticket, { props: { data: page() } });
    await fireEvent.click(button()!);
    const d = within(await screen.findByRole('dialog'));
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_returned()) }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'payments_changed' }, { status: 409 }));
    invalidate.mockImplementation(async () => {
      await view.rerender({
        data: page({
          saleVoid: {
            money: [{ method: 'card', label: 'Card', amount: 100, drawer: false }],
            paymentsRevision: 'r2',
          },
        }),
      });
    });
    await fireEvent.click(confirm(d));
    expect(await d.findByText(m.pos_sale_void_err_payments())).toBeTruthy();
    expect(d.queryByText(/Hand over from your till/)).toBeNull();
    expect(confirm(d).disabled).toBe(true);
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_returned()) }));
    await waitFor(() => expect(confirm(d).disabled).toBe(false));
    await fireEvent.click(confirm(d));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sent(1).paymentsRevision).toBe('r2');
  });

  const cardOnly = {
    money: [{ method: 'card', label: 'Card', amount: 100, drawer: false }],
    paymentsRevision: 'r2',
  };
  async function answered() {
    const view = render(Ticket, { props: { data: page() } });
    await fireEvent.click(button()!);
    const d = within(await screen.findByRole('dialog'));
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_returned()) }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    expect(confirm(d).disabled).toBe(false);
    return { view, d };
  }

  it('asks for the choice again when a refusal about something else brings other payments', async () => {
    const { view, d } = await answered();
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'no_open_shift' }, { status: 409 }));
    invalidate.mockImplementation(async () => {
      await view.rerender({ data: page({ saleVoid: cardOnly }) });
    });
    await fireEvent.click(confirm(d));
    expect(await d.findByText(m.pos_sale_void_err_no_shift())).toBeTruthy();
    expect(d.queryByRole('radio', { checked: true })).toBeNull();
    expect(confirm(d).disabled).toBe(true);
    expect((reason(d) as HTMLTextAreaElement).value).toBe('By mistake');
  });

  it('a refresh keeps the choice for the same payments, and clears it and says so for others', async () => {
    const { view, d } = await answered();
    await view.rerender({ data: page() });
    expect(confirm(d).disabled).toBe(false);
    await view.rerender({ data: page({ saleVoid: cardOnly }) });
    expect(d.getByText(m.pos_sale_void_err_payments())).toBeTruthy();
    expect(confirm(d).disabled).toBe(true);
    expect((reason(d) as HTMLTextAreaElement).value).toBe('By mistake');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clears the choice after changed payments also when the page cannot be refreshed', async () => {
    const { d } = await answered();
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'payments_changed' }, { status: 409 }));
    invalidate.mockRejectedValueOnce(new Error('offline'));
    await fireEvent.click(confirm(d));
    await waitFor(() => expect(d.queryByRole('radio', { checked: true })).toBeNull());
    expect(confirm(d).disabled).toBe(true);
    expect((reason(d) as HTMLTextAreaElement).value).toBe('By mistake');
  });

  it('another sale closes the dialog and starts empty, also when the first answer comes late', async () => {
    const { view, d } = await answered();
    let answer!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await fireEvent.click(confirm(d));
    await view.rerender({ data: page({ ticket: { id: 't2', humanId: 'POS-2' } }) });
    expect(screen.queryByRole('dialog')).toBeNull();
    await fireEvent.click(button()!);
    const next = within(await screen.findByRole('dialog'));
    expect(next.getByRole('heading', { name: /POS-2/ })).toBeTruthy();
    expect(next.queryByRole('radio', { checked: true })).toBeNull();
    expect((reason(next) as HTMLTextAreaElement).value).toBe('');
    answer(Response.json({ ok: true }));
    await waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(next.getByRole('heading', { name: /POS-2/ })).toBeTruthy();
    await fireEvent.click(next.getByRole('radio', { name: new RegExp(m.pos_void_kept()) }));
    await fireEvent.input(reason(next), { target: { value: 'Second' } });
    await fireEvent.click(confirm(next));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/pos/tickets/t2/void');
    expect(sent(1)).toMatchObject({ reason: 'Second', refund: 'none' });
  });

  it('cannot be closed while the void is on its way', async () => {
    const { d } = await answered();
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    await fireEvent.click(confirm(d));
    const close = d.getAllByRole('button', { name: m.common_close() }) as HTMLButtonElement[];
    expect(close.map((b) => b.disabled)).toEqual([true]);
  });

  it('says that the sale is void but its products did not return, and links the movement', async () => {
    const d = await open({ ticket: { stockEntryId: 'entry-1' } });
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_kept()) }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    fetchMock.mockResolvedValueOnce(
      Response.json({ ticket: { stockWarning: { code: 'void_stock_failed', message: 'x' } } }),
    );
    await fireEvent.click(confirm(d));
    expect((await d.findByRole('alert')).textContent).toBe(m.pos_sale_void_err_stock());
    expect(d.getByRole('link').getAttribute('href')).toBe('/stock/entries/entry-1');
    expect(d.queryByRole('button', { name: m.pos_sale_void_action() })).toBeNull();
    cleanup();
    render(Ticket, {
      props: {
        data: page({
          ticket: { status: 'void', stockWarning: { code: 'void_stock_failed', message: 'x' } },
        }),
      },
    });
    expect(screen.getByText(m.pos_sale_void_err_stock())).toBeTruthy();
  });

  it('is a modal dialog: focus starts on the first choice, Escape closes it and focus returns', async () => {
    const view = render(Ticket, { props: { data: page() } });
    const opener = button()!;
    opener.focus();
    await fireEvent.click(opener);
    const dialog = (await screen.findByRole('dialog')) as HTMLDialogElement;
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getAllByRole('radio')[0]),
    );
    await assertPattern(view.container, 'dialog', {
      opener,
      press: async (key) => {
        if (key !== 'Escape') return;
        dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
        await waitFor(() => expect(dialog.open).toBe(false));
      },
    });
  });

  it.each([
    [
      'Close',
      (d: HTMLElement) => within(d).getAllByRole('button', { name: m.common_close() }).at(-1)!,
    ],
    ['X', (d: HTMLElement) => within(d).getAllByRole('button', { name: m.common_close() }).at(0)!],
  ])('%s asks before it throws away what was written', async (_name, close) => {
    const d = await open();
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    await fireEvent.click(close(dialog));
    expect(dialog.open).toBe(true);
    expect(document.querySelectorAll('dialog[open]')).toHaveLength(2); // the discard question
  });

  it.each([
    ['the keyboard', () => button()!.focus()],
    [
      'a mouse that leaves the focus on the page',
      () => expect(document.activeElement).toBe(document.body),
    ],
  ])('puts the focus on the record of the void, opened with %s', async (_name, before) => {
    const view = render(Ticket, { props: { data: page() } });
    before();
    await fireEvent.click(button()!);
    const d = within(await screen.findByRole('dialog'));
    await fireEvent.click(d.getByRole('radio', { name: new RegExp(m.pos_void_kept()) }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    invalidate.mockImplementation(async () => {
      await view.rerender({ data: page({ ticket: { status: 'void' } }) });
    });
    await fireEvent.click(confirm(d));
    const record = await screen.findByRole('region', { name: m.pos_sale_void_card() });
    await waitFor(() => expect(document.activeElement).toBe(record));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows that a sale was voided to charge it again', () => {
    render(Ticket, {
      props: { data: page({ ticket: { status: 'void', metadata: { voidPurpose: 'recharge' } } }) },
    });
    expect(screen.getByText(m.pos_sale_void_for_recharge())).toBeTruthy();
  });

  it('shows who voided the sale, when and why', () => {
    render(Ticket, {
      props: {
        data: page({
          ticket: {
            status: 'void',
            voidedAt: new Date('2026-12-02T15:00:00Z'),
            metadata: { voidReason: 'Charged as cash by mistake' },
          },
          voidedByName: 'Fixture manager',
        }),
      },
    });
    expect(screen.getByText('Charged as cash by mistake')).toBeTruthy();
    expect(screen.getByText('Fixture manager')).toBeTruthy();
  });
});
