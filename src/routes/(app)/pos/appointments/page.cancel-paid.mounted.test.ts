// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import {
  EVENTS,
  EVENT_TYPES,
  FIXTURE_DAY,
  FIXTURE_TIME_ZONE,
  KINDS,
  RESOURCES,
  TAG_OPTIONS,
} from '../../../../../tests/fixtures/mobile-composition/seed';
import { calendarWindowScope } from '$lib/components/scheduling/calendar-window';
import * as m from '$lib/paraglide/messages';

/** Cancelling a paid appointment: asks first, then voids the sale and cancels the visit. */
vi.mock('$app/state', () => ({
  page: {
    url: new URL('http://localhost/pos/appointments'),
    params: {},
    route: { id: '/(app)/pos/appointments' },
    state: {},
    data: { user: { id: 'user-a' }, activeOrgId: 'org-a', permissions: { permissions: [] } },
  },
}));
vi.mock('$app/navigation', () => ({
  goto: vi.fn(async () => {}),
  invalidate: vi.fn(async () => {}),
  replaceState: vi.fn(),
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  onNavigate: vi.fn(),
}));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true, canViewPath: () => true }));
vi.mock('$lib/components/scheduling/BookingCalendar.svelte', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  default: (await import('$lib/components/scheduling/__fixtures__/AnchorProbe.svelte')).default,
}));
const { default: Agenda } = await import('./PageBody.svelte');

const calendarScope = calendarWindowScope('org-a', FIXTURE_TIME_ZONE);
const visit = EVENTS.filter((row) => row.groupId === 'g-visit');
const bookings = visit.map((row) => ({
  ...row,
  paid: true,
  funding: 'cash' as const,
  tickets: [{ id: 't1', humanId: 'POS-1' }],
}));
const answers = { bookings, invoices: [], accrualSummaries: [], tagOptions: [], closures: [] };
const data = {
  ...answers,
  view: 'week',
  pageView: 'week',
  viewInUrl: false,
  phoneHint: false,
  day: FIXTURE_DAY,
  orgTz: FIXTURE_TIME_ZONE,
  calendarScope,
  resources: RESOURCES,
  kinds: KINDS,
  eventTypes: EVENT_TYPES,
  categories: [],
  hours: {},
  tagOptions: TAG_OPTIONS,
  pending: [],
} as unknown as ComponentProps<typeof Agenda>['data'];

const sale = {
  ticket: { id: 't1', humanId: 'POS-1', currency: 'PEN', status: 'submitted', partyId: 'party-1' },
  payments: [
    { id: 'p1', method: 'cash', amount: '80.00', paidAt: '2026-09-14T15:00:00Z', metadata: {} },
  ],
  methods: [{ id: 'cash', label: 'Cash' }],
  usedCreditIds: [],
  saleVoid: { taxDocument: null, money: [], moneyOutside: null, paymentsRevision: 'r1' },
};
const writes: { url: string; body: unknown }[] = [];
beforeEach(() => {
  writes.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method && init.method !== 'GET') {
        writes.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ ok: true, ticket: { id: 't1' } });
      }
      if (url === '/api/pos/tickets/t1') return Response.json(sale);
      if (url.startsWith('/api/pos/appointments?'))
        return Response.json({ calendarScope, ...answers });
      return new Response(null, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('asks for a confirmation, sends nothing when it is closed, and then voids and cancels', async () => {
  const view = render(Agenda, { data });
  const ask = async () => {
    await fireEvent.click(await view.findByRole('button', { name: 'Open visit menu' }));
    await fireEvent.click(
      await view.findByRole('menuitem', { name: m.pos_appt_ctx_cancel_paid() }),
    );
    return within(await view.findByRole('alertdialog'));
  };
  let dialog = await ask();
  expect(dialog.getByText(m.pos_appt_cancel_paid_title())).toBeTruthy();
  await fireEvent.click(dialog.getByRole('button', { name: m.common_cancel() }));
  await waitFor(() => expect(view.queryByRole('alertdialog')).toBeNull());
  expect(writes).toEqual([]);

  dialog = await ask();
  await fireEvent.click(await dialog.findByLabelText(new RegExp(m.pos_void_returned())));
  expect(writes).toEqual([]);
  await fireEvent.click(dialog.getByRole('button', { name: m.pos_appt_cancel_paid_confirm() }));
  await waitFor(() => expect(writes).toHaveLength(2));
  const [voided, cancelled] = writes;
  expect(voided).toEqual({
    url: '/api/pos/tickets/t1/void',
    body: {
      refund: 'cash',
      paymentsRevision: 'r1',
      purpose: 'appointment',
      bookingId: expect.stringMatching(/./),
    },
  });
  expect(visit.map((b) => b.id)).toContain((voided!.body as { bookingId: string }).bookingId);
  expect(cancelled).toMatchObject({
    url: `/api/pos/appointments/${(voided!.body as { bookingId: string }).bookingId}/group`,
    body: { status: 'cancelled' },
  });
});

it('voids a missed visit’s sale without a status-change request', async () => {
  const view = render(Agenda, {
    data: {
      ...data,
      bookings: data.bookings
        .slice(0, 1)
        .map((booking) => ({ ...booking, status: 'no_show', groupId: null })),
    },
  });
  await fireEvent.click(await view.findByRole('button', { name: 'Open visit menu' }));
  await fireEvent.click(await view.findByRole('menuitem', { name: m.pos_void_action() }));

  const dialog = within(await view.findByRole('alertdialog'));
  expect(dialog.getByText(m.pos_appt_void_missed_message())).toBeTruthy();
  expect(dialog.getByText('#POS-1')).toBeTruthy();
  await fireEvent.click(await dialog.findByLabelText(new RegExp(m.pos_void_returned())));
  expect(writes).toEqual([]);

  await fireEvent.click(dialog.getByRole('button', { name: m.pos_void_action() }));
  await waitFor(() => expect(view.queryByRole('alertdialog')).toBeNull());
  expect(writes).toEqual([
    {
      url: '/api/pos/tickets/t1/void',
      body: {
        refund: 'cash',
        paymentsRevision: 'r1',
        purpose: 'appointment',
        bookingId: expect.stringMatching(/./),
        preserveMissedVisit: true,
      },
    },
  ]);
});
