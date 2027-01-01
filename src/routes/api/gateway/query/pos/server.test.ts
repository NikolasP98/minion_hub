import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  tickets: vi.fn(),
  sellables: vi.fn(),
  shift: vi.fn(),
}));
vi.mock('../../_shared/action-auth', () => ({ requireAssistantCapability: mocks.authorize }));
vi.mock('$server/services/pos.service', () => ({
  listTickets: mocks.tickets,
  listSellables: mocks.sellables,
  getOpenShift: mocks.shift,
}));
import { GET } from './+server';

const ctx = { tenantId: 'org-fixture', profileId: 'user-fixture' };
const warning = {
  code: 'negative_stock',
  message: 'Supply: requested 2, available 1',
  items: [{ itemId: 'i1', itemName: 'Supply', itemCode: 'S1', requested: 2, available: 1 }],
};
const tickets = [
  { id: 't1', humanId: 'POS-1', stockWarning: warning },
  { id: 't2', stockWarning: null },
];
const sellables = [
  {
    productId: 'p1',
    code: 'P1',
    name: 'Product',
    category: 'test',
    unitPrice: 5,
    kind: 'product',
    stockQty: 7,
    hasMapping: true,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tickets.mockResolvedValue(tickets);
  mocks.sellables.mockResolvedValue(sellables);
});

async function query(mode: string, stockView: boolean) {
  mocks.authorize.mockResolvedValue({
    ctx,
    capabilities: {
      can: (module: string, action: string) => stockView && module === 'stock' && action === 'view',
    },
  });
  const url = new URL(`http://localhost/api/gateway/query/pos?mode=${mode}&shiftId=s1&limit=3`);
  return (await GET({ locals: {}, url } as Parameters<typeof GET>[0])).json();
}

describe('assistant POS list and the stock view permission', () => {
  it('omits stock warnings from the sales list without stock view', async () => {
    expect(await query('tickets', false)).toEqual({
      mode: 'tickets',
      stockVisible: false,
      tickets: [{ id: 't1', humanId: 'POS-1' }, { id: 't2' }],
    });
    expect(mocks.authorize).toHaveBeenCalledWith(expect.anything(), expect.any(URL), 'pos', 'view');
    expect(mocks.tickets).toHaveBeenCalledWith(ctx, { shiftId: 's1', limit: 3 });
    expect(tickets[0].stockWarning).toEqual(warning);
  });
  it('keeps sales list warnings with stock view', async () => {
    expect(await query('tickets', true)).toEqual({ mode: 'tickets', tickets });
  });
  it.each([false, true])('keeps the product list with stock view %s', async (stockView) => {
    expect(await query('sellables', stockView)).toEqual({ mode: 'sellables', sellables });
  });
});
