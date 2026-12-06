// Dummy spec 144 load outputs (invented items and amounts): the /stock overview
// with items whose movements don't add up, and a receipt form for one item.
import type { Granted } from '$lib/permissions';
import type { PageData as Overview } from '../../../../routes/(app)/stock/$types';
import type { PageData as NewEntry } from '../../../../routes/(app)/stock/entries/new/$types';

type OverviewData = Granted<Overview['stock']>;
type NewEntryData = Granted<NewEntry['stock']>;

const since = (humanId: string, type: string, day: number) => ({
  entryId: `00000000-0000-4000-8000-0000000001${day}`,
  type,
  humanId,
  postedAt: new Date(Date.UTC(2026, 10, day, 15, 0, 0)).toISOString(),
});

export const stockOverviewGapsData = {
  series: [],
  seriesDays: 90,
  totalValuation: 48_210.4,
  itemCount: 24,
  warehouseCount: 2,
  lowStock: [],
  recentMovements: {
    surface: 'recent',
    projection: 'full',
    rows: [],
    nextCursor: null,
    enrichmentAvailability: 'available',
    reason: null,
  },
  gaps: [
    {
      itemId: 'it-filler',
      itemName: 'Relleno HA 1 ml',
      warehouseId: 'wh-main',
      gap: 3512.68,
      since: since('STE-2026-00412', 'adjustment', 12),
    },
    {
      itemId: 'it-vol',
      itemName: 'Relleno HA Volumen',
      warehouseId: 'wh-main',
      gap: -41.15,
      since: since('STE-2026-00433', 'receipt', 18),
    },
  ],
  hasData: true,
} as unknown as OverviewData;

export const stockOverviewCleanData = { ...stockOverviewGapsData, gaps: [] } as OverviewData;

/** A receipt for one item that averages S/ 250 in the main warehouse. */
export const stockReceiptData = {
  items: [{ id: 'it-vol', code: 'VOL', name: 'Relleno HA Volumen', uom: 'unit' }],
  warehouses: [{ id: 'wh-main', name: 'Principal', isDefault: true }],
  bins: [{ itemId: 'it-vol', warehouseId: 'wh-main', qty: 4, rate: 250 }],
  purchases: [],
  fx: { currency: 'PEN', base: 'USD', quote: 'PEN', rate: 3.75 },
} as unknown as NewEntryData;
