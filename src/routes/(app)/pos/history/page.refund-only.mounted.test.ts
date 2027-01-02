// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { formatMoney } from '$lib/utils/format';
import PageBody from './PageBody.svelte';

vi.mock('$app/state', () => ({
  page: { url: new URL('http://localhost/pos/history'), params: {}, state: {}, data: {} },
}));
vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  replaceState: vi.fn(),
}));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => false, canViewPath: () => true }));

afterEach(cleanup);

const shift = (id: string, openedByName: string, totals: Record<string, number>) => ({
  id,
  openedByName,
  openedAt: new Date('2026-11-14T14:00:00Z'),
  closedAt: new Date('2026-11-14T22:00:00Z'),
  expected: totals,
  counted: totals,
});

it('opens a till that only returned money, and not one without any payment', async () => {
  const data = {
    orgTz: 'America/Lima',
    finTz: 'America/Lima',
    view: 'table',
    day: '2026-11-14',
    emissionMode: 'off',
    lockedPeriods: [],
    payments: [],
    tickets: [],
    // The newest till opens by itself, so the refund sits on an older one.
    shifts: [
      shift('newest', 'Ana', {}),
      shift('refund-only', 'Rosa', { plin: -100 }),
      shift('no-payments', 'Luis', {}),
    ],
    methodTotals: { 'refund-only': { plin: -100 } },
    neverArrivedAfterClose: {},
  } as unknown as ComponentProps<typeof PageBody>['data'];
  render(PageBody, { data });
  const row = (cashier: string) => screen.getByText(cashier).closest('tr')!;
  expect(screen.queryByRole('row', { name: /^plin/ })).toBeNull();
  const expand = { name: m.data_table_expand() };
  expect(within(row('Luis')).queryByRole('button', expand)).toBeNull();

  await fireEvent.click(within(row('Rosa')).getByRole('button', expand));
  const cells = within(screen.getByRole('row', { name: /^plin/ })).getAllByRole('cell');
  const minus = formatMoney(-100);
  expect(cells.map((cell) => cell.textContent?.trim())).toEqual([
    'plin',
    minus,
    minus,
    minus,
    formatMoney(0),
  ]);
  expect(screen.getByText(m.pos_history_no_listed_sales())).toBeTruthy();
});
