import { describe, expect, it, vi } from 'vitest';
import { load } from './+page.server';

vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: async () => ({ tenantId: 'test-org' }),
  isDenied: () => false,
}));
vi.mock('$server/services/stock.service', () => ({
  getEntry: async () => ({
    entry: { type: 'transfer', status: 'submitted' },
    lines: [
      { itemId: 'coded' },
      { itemId: 'uncoded' },
      { itemId: 'empty-code' },
      { itemId: 'unresolved' },
    ],
  }),
  listItems: async () => [
    { id: 'coded', name: 'Small dressing', code: 'STK-042', uom: 'unit' },
    { id: 'uncoded', name: 'Paper wrap', code: null },
    { id: 'empty-code', name: 'Storage tray', code: '' },
  ],
  listWarehouses: async () => [],
}));
vi.mock('$server/services/party.service', () => ({ getParty: vi.fn() }));
vi.mock('$server/services/stock-corrections.service', () => ({
  getReplacementEntryId: async () => null,
}));
vi.mock('$server/services/record-locks.service', () => ({
  isOrgOwner: vi.fn(),
  recordLockForCtx: vi.fn(),
}));
vi.mock('$server/services/stock-checkpoints', () => ({
  stockEntryCheckpointHistory: async () => null,
}));

describe('/stock/entries/[id] loader', () => {
  it('puts the item name before its code and retains the fallbacks', async () => {
    const page = await load({
      locals: {},
      params: { id: '00000000-0000-4000-8000-000000000001' },
      depends: () => {},
    } as Parameters<typeof load>[0]);

    expect(page).toMatchObject({
      stock: {
        lines: [
          { itemLabel: 'Small dressing · STK-042', itemUom: 'unit' },
          { itemLabel: 'Paper wrap' },
          { itemLabel: 'Storage tray' },
          { itemLabel: 'unresolved' },
        ],
      },
    });
  });
});
