// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { posSettings, sellData } from '$lib/stories/Layouts/_fixtures/pos';
import * as m from '$lib/paraglide/messages';
import Sell from './PageBody.svelte';

/** Voiding a sale from the activity of today in the till. */
vi.mock('$app/state', () => ({
  page: {
    url: new URL('http://localhost/pos/sell'),
    params: {},
    route: { id: '/(app)/pos/sell' },
    state: {},
    data: { user: { id: 'actor-a' }, activeOrgId: 'org-a', permissions: { permissions: [] } },
  },
}));
const invalidate = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$app/navigation', () => ({
  invalidate,
  goto: vi.fn(),
  replaceState: vi.fn(),
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  onNavigate: vi.fn(),
}));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true, canViewPath: () => true }));
vi.mock('$lib/components/pos/shift-dialogs-context', async (original) => ({
  ...(await original<object>()),
  getShiftDialogs: () => ({ open: vi.fn(), close: vi.fn() }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('sends what the person saw and that it comes from the till, after the confirmation', async () => {
  const writes: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        writes.push([url, JSON.parse(String(init.body))]);
        return Response.json({ ok: true, ticket: { id: 't1' } });
      }
      return url === '/api/pos/tickets/t1'
        ? Response.json({
            ticket: {
              id: 't1',
              humanId: 'POS-1',
              currency: 'PEN',
              status: 'submitted',
              partyId: null,
            },
            payments: [],
            methods: [],
            usedCreditIds: [],
            saleVoid: {
              taxDocument: null,
              money: [],
              moneyOutside: null,
              paymentsRevision: 'r1',
            },
          })
        : Response.json({});
    }),
  );
  const ticket = {
    id: 't1',
    humanId: 'POS-1',
    status: 'submitted',
    submittedAt: new Date(),
    total: '100.00',
    customerName: 'Fixture client',
    payments: [],
    stockEntryId: null,
    stockWarning: null,
  };
  const data = {
    ...sellData,
    activity: Promise.resolve({ todayTickets: [ticket], todayShifts: [] }),
  } as unknown as typeof sellData;
  const view = render(Sell, { data, posSettings } as never);
  await fireEvent.click(view.getByText(m.pos_sell_activity_button()));
  await fireEvent.click(await view.findByRole('button', { name: m.pos_void(), hidden: true }));
  const dialog = within(await view.findByRole('alertdialog'));
  await waitFor(() => expect(dialog.queryByRole('status')).toBeNull());
  expect(writes).toEqual([]);
  await fireEvent.click(dialog.getByRole('button', { name: m.pos_void_action() }));
  await waitFor(() =>
    expect(writes).toEqual([
      ['/api/pos/tickets/t1/void', { refund: 'none', paymentsRevision: 'r1', purpose: 'till' }],
    ]),
  );
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith('pos:shift'));
});
