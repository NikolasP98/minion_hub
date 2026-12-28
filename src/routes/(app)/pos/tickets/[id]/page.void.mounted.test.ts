// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import * as m from '$lib/paraglide/messages';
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
  taxDocument: null as string | null,
  money: [
    { method: 'cash', label: 'Cash', amount: 30, drawer: true },
    { method: 'card', label: 'Card', amount: 70, drawer: false },
  ],
  creditUsed: 0,
  creditMismatch: false,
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
    payments: [],
    emissions: [],
    methods: [],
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

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
beforeEach(() => {
  rights.pos = new Set(['view', 'edit', 'manage']);
  fetchMock.mockClear();
  invalidate.mockClear();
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
    await fireEvent.click(d.getByRole('radio', { name: m.pos_sale_void_refund_now() }));
    await fireEvent.input(reason(d), { target: { value: '   ' } });
    expect(confirm(d).disabled).toBe(true);
    await fireEvent.input(reason(d), { target: { value: '  By mistake ' } });
    await fireEvent.click(confirm(d));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith('pos:ticket'));
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pos/tickets/t1/void');
    expect(sent()).toEqual({ salePage: true, reason: 'By mistake', refund: 'cash' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers store credit only when the sale has a client and spent none', async () => {
    const credit = m.pos_sale_void_refund_credit();
    let d = await open();
    expect(d.getByRole('radio', { name: credit })).toBeTruthy();
    cleanup();
    d = await open({ ticket: { partyId: null } });
    expect(d.queryByRole('radio', { name: credit })).toBeNull();
    expect(d.getByText(m.pos_sale_void_no_client())).toBeTruthy();
    cleanup();
    d = await open({ saleVoid: { creditUsed: 40 } });
    expect(d.queryByRole('radio', { name: credit })).toBeNull();
    expect(d.getByText(m.pos_sale_void_credit_only_once())).toBeTruthy();
    cleanup();
    d = await open({ saleVoid: { creditUsed: 40, creditMismatch: true } });
    expect(d.getAllByRole('radio')).toHaveLength(1);
    expect(d.getByText(m.pos_sale_void_credit_mismatch())).toBeTruthy();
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
      { saleVoid: { taxDocument: 'B001-7' } },
      () => m.pos_sale_void_err_document(),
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
    ['already_void', 409, () => m.pos_sale_void_err_already()],
    ['void_too_old', 409, () => m.pos_sale_void_err_too_old_now()],
    ['', 403, () => m.pos_appt_cancel_paid_forbidden()],
    ['stock_busy', 503, () => m.busy_try_again()],
    ['', 500, () => m.pos_sale_void_err_unknown()],
  ])('explains the refusal %s (%i) and keeps the dialog open', async (code, status, text) => {
    fetchMock.mockResolvedValueOnce(Response.json({ code }, { status }));
    const d = await open();
    await fireEvent.click(d.getByRole('radio', { name: m.pos_sale_void_refund_none() }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    await fireEvent.click(confirm(d));
    expect(await d.findByText(text())).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const appointments = [
    { id: 'b-live', status: 'accepted', start: new Date('2026-12-10T15:00:00Z') },
    { id: 'b-done', status: 'completed', start: new Date('2026-12-01T15:00:00Z') },
  ];
  it('leaves a linked appointment alone unless the person ticks the box', async () => {
    const d = await open({ saleVoid: { appointments } });
    expect(d.getByText(m.pos_sale_void_appointment())).toBeTruthy();
    expect(d.getAllByRole('link')).toHaveLength(2);
    const box = d.getByRole('checkbox') as HTMLInputElement;
    expect(box.checked).toBe(false);
    await fireEvent.click(d.getByRole('radio', { name: m.pos_sale_void_refund_none() }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    await fireEvent.click(confirm(d));
    await waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('cancels only the live appointment after the void, and says so when that fails', async () => {
    fetchMock.mockImplementation(async (url) =>
      url.includes('/appointments/')
        ? Response.json({}, { status: 409 })
        : Response.json({ ok: true }),
    );
    const d = await open({ saleVoid: { appointments } });
    await fireEvent.click(d.getByRole('checkbox'));
    await fireEvent.click(d.getByRole('radio', { name: m.pos_sale_void_refund_none() }));
    await fireEvent.input(reason(d), { target: { value: 'By mistake' } });
    await fireEvent.click(confirm(d));
    expect(await d.findByText(m.pos_sale_void_appointment_failed())).toBeTruthy();
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/pos/tickets/t1/void',
      '/api/pos/appointments/b-live',
    ]);
    expect(sent(1)).toEqual({ status: 'cancelled' });
    expect(d.queryByRole('button', { name: m.pos_sale_void_action() })).toBeNull();
  });

  it('offers no appointment choice without the right to edit, or when none is live', async () => {
    rights.pos.delete('edit');
    let d = await open({ saleVoid: { appointments } });
    expect(d.queryByRole('checkbox')).toBeNull();
    cleanup();
    rights.pos.add('edit');
    d = await open({ saleVoid: { appointments: [appointments[1]!] } });
    expect(d.queryByRole('checkbox')).toBeNull();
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
