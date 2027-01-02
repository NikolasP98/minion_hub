// @vitest-environment happy-dom
/** Charging one appointment inside a page: one sale, in the till's own terms, never two. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { page } from '$app/state';
import AppointmentCharge from './AppointmentCharge.svelte';
import { toastError, toastWarning } from '$lib/state/ui/toast.svelte';

vi.mock('$lib/state/ui/toast.svelte', () => ({
  toastError: vi.fn(),
  toastWarning: vi.fn(),
}));

const method = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  label: id,
  takesTendered: id === 'cash',
  drawsOnCredit: false,
  requiresCreditDecision: false,
  enabled: true,
  ...over,
});
const posSettings = {
  methods: [method('cash'), method('yape'), method('credit', { drawsOnCredit: true })],
  paymentPolicyRevision: 'a'.repeat(64),
  shiftMode: 'manual',
};
let next = 0;
const props = (over: Record<string, unknown> = {}) =>
  ({
    lines: [
      {
        kind: 'service',
        productId: 'p1',
        bookingId: `b${++next}`,
        title: 'Lip filler',
        qty: 1,
        unitPrice: 850,
      },
    ],
    partyId: 'party-1',
    customerName: 'Valeria R.',
    currency: 'PEN',
    posSettings,
    oncharged: vi.fn(),
    ontill: vi.fn(),
    ...over,
  }) as never as Parameters<typeof render<typeof AppointmentCharge>>[1] & {
    oncharged: ReturnType<typeof vi.fn>;
  };
let answers: (() => Response)[];
let sent: { ticketId: string; lines: unknown[]; payments: unknown[] }[];
const sold = () =>
  Response.json({ ok: true, ticket: { id: 't1', humanId: 'POS-1' }, stockWarning: null });

beforeEach(() => {
  sent = [];
  answers = [];
  vi.clearAllMocks();
  page.data = { user: { id: 'u' }, activeOrgId: 'org-a', openShift: { id: 's' } };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return (answers.shift() ?? sold)();
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  page.data = {};
});
const chargeButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Charge/ });
const payWith = async (name: RegExp) => {
  await fireEvent.click(screen.getByRole('button', { name }));
  await fireEvent.click(chargeButton());
};

describe('AppointmentCharge', () => {
  it('waits for the full amount, then sends one sale tied to the appointment', async () => {
    const p = props();
    render(AppointmentCharge, p);
    expect(chargeButton().disabled).toBe(true);
    await payWith(/^yape/);
    await waitFor(() => expect(p.oncharged).toHaveBeenCalledOnce());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      partyId: 'party-1',
      lines: [{ kind: 'service', finProductId: 'p1', qty: 1, unitPrice: 850, discount: 0 }],
      payments: [{ method: 'yape', amount: 850, tendered: null }],
      allowNegativeStock: false,
    });
  });

  it('leaves store credit to the till', () => {
    render(AppointmentCharge, props());
    expect(screen.queryByRole('button', { name: /^credit/ })).toBeNull();
  });

  it('a lost answer re-reads the appointment, and a retry after reopening repeats the same sale', async () => {
    answers = [
      () => {
        throw new TypeError('Failed to fetch');
      },
    ];
    const p = props();
    render(AppointmentCharge, p);
    await payWith(/^yape/);
    await waitFor(() => expect(p.oncharged).toHaveBeenCalledWith(null));
    expect(screen.getByRole('alert').textContent).toContain('will not be charged twice');
    cleanup();
    render(AppointmentCharge, p);
    await payWith(/^yape/);
    await waitFor(() => expect(p.oncharged).toHaveBeenCalledTimes(2));
    expect(sent[1].ticketId).toBe(sent[0].ticketId);
  });

  it('a lost answer for products alone promises nothing and points to the sales history', async () => {
    answers = [
      () => {
        throw new TypeError('Failed to fetch');
      },
    ];
    const cream = { kind: 'product', productId: 'p2', bookingId: `b${++next}`, title: 'Cream' };
    render(AppointmentCharge, props({ lines: [{ ...cream, qty: 1, unitPrice: 30 }] }));
    await payWith(/^yape/);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toContain('will not be charged twice');
    expect(alert.textContent).toContain('sales history');
  });

  it('a sale whose stock could not be posted warns like the till', async () => {
    answers = [
      () =>
        Response.json({
          ok: true,
          ticket: { id: 't1', humanId: 'POS-1' },
          stockWarning: { message: 'no default warehouse' },
        }),
    ];
    const p = props();
    render(AppointmentCharge, p);
    await payWith(/^yape/);
    await waitFor(() => expect(p.oncharged).toHaveBeenCalledOnce());
    expect(toastWarning).toHaveBeenCalledWith(
      'Sale POS-1 recorded',
      'Sale recorded; stock pending: no default warehouse',
    );
  });

  const shortage = () =>
    Response.json(
      {
        error: 'insufficient stock: raw server text',
        code: 'insufficient_stock',
        items: [{ itemName: 'Cream', requested: 2, available: 1 }],
      },
      { status: 409 },
    );

  it('too little stock is said in the words of the till', async () => {
    answers = [shortage];
    render(AppointmentCharge, props());
    await payWith(/^yape/);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Not enough stock: Cream: need 2, have 1');
  });

  it('a refusal that arrives after staff moved on is still said, with the client’s name', async () => {
    let answer = (_: Response) => {};
    vi.stubGlobal('fetch', (url: string) =>
      url === '/api/pos/tickets'
        ? new Promise<Response>((resolve) => (answer = resolve))
        : Promise.resolve(Response.json({ reservation: null })),
    );
    const idle = answer;
    const p = props();
    render(AppointmentCharge, p);
    await payWith(/^yape/);
    await waitFor(() => expect(answer).not.toBe(idle));
    cleanup();
    answer(shortage());
    await waitFor(() => expect(toastError).toHaveBeenCalledOnce());
    expect(toastError).toHaveBeenCalledWith(
      expect.stringContaining('Valeria R.'),
      'Not enough stock: Cream: need 2, have 1',
    );
  });

  it('a refusal says why and charges nothing', async () => {
    answers = [() => Response.json({ error: 'x', code: 'booking_dead' }, { status: 409 })];
    const p = props();
    render(AppointmentCharge, p);
    await payWith(/^yape/);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBeTruthy());
    expect(screen.getByRole('alert').textContent).not.toBe('x');
    expect(p.oncharged).not.toHaveBeenCalled();
  });

  it('charged by someone else meanwhile: names that sale and re-reads the appointment', async () => {
    answers = [
      () =>
        Response.json(
          {
            error: 'appointment already charged on POS-2026-00007',
            code: 'booking_already_charged',
          },
          { status: 409 },
        ),
    ];
    const p = props();
    render(AppointmentCharge, p);
    await payWith(/^yape/);
    await waitFor(() => expect(p.oncharged).toHaveBeenCalledWith(null));
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('POS-2026-00007'));
    expect(sent).toHaveLength(1);
  });

  it('without an open shift there is nothing to charge with', () => {
    page.data = { ...page.data, openShift: null };
    render(AppointmentCharge, props());
    expect(screen.queryByRole('button', { name: /^Charge/ })).toBeNull();
    expect(screen.getByRole('status')).toBeTruthy();
  });
});
