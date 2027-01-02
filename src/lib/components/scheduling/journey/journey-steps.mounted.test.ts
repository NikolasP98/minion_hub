// @vitest-environment happy-dom
/** "Products used" on the page: what is left in stock, and a visit that changes while it is open. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import { page } from '$app/state';
import JourneySteps from './JourneySteps.svelte';

const member = (id: string, seq: number) => ({
  id,
  seq,
  eventTypeId: 'et',
  eventTypeTitle: `Service ${id}`,
  productId: `p-${id}`,
  status: 'accepted',
});
const row = (id: string) => ({ id, title: id, price: 100, paid: false, paidAmount: 0 });
const props = (...ids: string[]) =>
  ({
    detail: {
      booking: { id: 'a', status: 'accepted', eventTypeId: 'et', attendeeName: 'Ana' },
      contact: null,
      plan: null,
      accrual: null,
      tickets: [],
      products: [],
      visit: { groupId: 'g', members: ids.map(member) },
    },
    rows: ids.map(row),
    eventTypes: [],
    posSettings: { methods: [] },
    timeZone: 'America/Lima',
    onstatus: vi.fn(),
    onchanged: vi.fn(),
    ontill: vi.fn(),
    onnext: vi.fn(),
  }) as never;
let counted = false;
const COUNT = {
  countId: '00000000-0000-4000-8000-000000000001',
  humanId: 'CNT-1',
  countedAt: '2027-01-04T15:00:00.000Z',
  timeZone: 'America/Lima',
};

beforeEach(() => {
  counted = false;
  page.data = {
    user: { id: 'u' },
    activeOrgId: 'org-a',
    permissions: { permissions: ['pos:view', 'pos:create', 'pos:edit', 'stock:view'] },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/stock/bins')
        return Response.json([{ itemId: 'i1', warehouseId: 'w1', qty: '1' }]);
      if (!url.includes('/complete')) return new Response(null, { status: 404 });
      const item = { itemId: 'i1', itemName: 'Vial', uom: 'unit', qtyPerUnit: 1 };
      return Response.json({
        completionRevision: url,
        warehouseId: 'w1',
        issuedAtSale: null,
        accruals: [],
        defaults: [{ ...item, consumptionUom: null, unitsPerStockUom: null }],
        ...(counted && url.includes('/a/') ? { checkpoints: { i1: COUNT } } : {}),
      });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  page.data = {};
});
const text = () => screen.getByRole('list', { name: /steps/i }).textContent!;

it('two services that use the same supply count down from one shelf', async () => {
  render(JourneySteps, props('a', 'b'));
  await waitFor(() => expect(text()).toContain('1 → 0 unit'));
  expect(text().split('1 → 0 unit')).toHaveLength(2);
  expect(text()).toContain('In stock: 0 unit. Not enough for this visit.');
});

it('a supply that a stock count already covers takes nothing from the shelf', async () => {
  counted = true;
  render(JourneySteps, props('a', 'b'));
  await waitFor(() => expect(text()).toContain('1 → 0 unit'));
  expect(text().split('1 → 0 unit')).toHaveLength(2);
  expect(text()).not.toContain('Not enough');
});

it('a service added while the step is open is read and shown', async () => {
  const view = render(JourneySteps, props('a', 'b'));
  await waitFor(() => expect(text()).toContain('Service b'));
  await view.rerender(props('a', 'b', 'c'));
  await waitFor(() => expect(text()).toContain('Service c'));
  const reads = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
  expect(reads).toContain('/api/pos/appointments/c/complete?after=a,b');
});
