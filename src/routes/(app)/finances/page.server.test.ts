import { expect, it, vi } from 'vitest';
import type { PageServerData } from './$types';
import { load } from './+page.server';

const { shouldMaskSensitive, series } = vi.hoisted(() => ({
  shouldMaskSensitive: vi.fn(),
  series: [
    {
      bucket: '2026-03-01',
      revenue: 29_500,
      invoices: 12,
      tax: 4_500,
      voided: 150,
      opCost: 8_000,
      discount: 123.45,
      gross: 25_000,
      newInternalAmount: 91_357,
    },
  ],
}));

vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: async () => ({ tenantId: 'qa-org' }),
  isDenied: () => false,
}));
vi.mock('$server/services/rbac.service', () => ({ shouldMaskSensitive }));
vi.mock('$server/services/finance.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$server/services/finance.service')>()),
  getFinSettings: async () => ({ timezone: 'America/Lima' }),
  financeDataSpan: async () => ({ min: '2026-03-01', max: '2026-03-31' }),
  financeSummary: async () => ({
    totalNet: 29_500,
    totalCogs: 8_000,
    totalDiscount: 123.45,
    totalGross: 25_000,
    netRevenue: 17_000,
    invoiceCount: 12,
    sensitiveMasked: false,
    futureSensitiveAmount: 91_357,
  }),
  revenueSeries: async () => series,
  topProducts: async () => [
    { productId: 'fixture', code: 'SKU1', name: 'Fixture', revenue: 25_123.45, qty: 2, lines: 1 },
  ],
  topClients: async () => [],
}));

async function readStream(masked: boolean) {
  shouldMaskSensitive.mockResolvedValue(masked);
  const result = (await load({
    locals: {},
    depends: () => {},
    url: new URL('http://localhost/finances?from=2026-03-01&to=2026-03-31&bucket=month'),
  } as Parameters<typeof load>[0])) as PageServerData;
  if (!('streamed' in result.finance)) throw new Error('Expected the Finance stream');
  return result.finance.streamed.data;
}

it('streams the chart projection for the viewer', async () => {
  const masked = await readStream(true);
  expect(masked.series).toEqual([
    {
      bucket: '2026-03-01',
      revenue: 29_500,
      invoices: 12,
      tax: 4_500,
      voided: 150,
      opCost: 0,
      discount: 0,
      gross: 0,
      sensitiveMasked: true,
    },
  ]);

  const allowed = await readStream(false);
  expect(allowed.series).toEqual(series);
  expect(allowed.summary).toMatchObject({ totalCogs: 8_000, sensitiveMasked: false });
});

it('streams the summary and product projections for the viewer', async () => {
  const masked = await readStream(true);
  expect(masked.summary).toMatchObject({ totalNet: 29_500, sensitiveMasked: true });
  expect(masked.summary).not.toHaveProperty('totalDiscount');
  expect(masked.summary).not.toHaveProperty('futureSensitiveAmount');
  expect(masked.summary).not.toHaveProperty('totalCogs');
  expect(masked.products).toEqual([
    { productId: 'fixture', code: 'SKU1', name: 'Fixture', qty: 2, lines: 1 },
  ]);

  const allowed = await readStream(false);
  expect(allowed.products[0]).toHaveProperty('revenue', 25_123.45);
});
