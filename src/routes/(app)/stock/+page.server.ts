import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import {
  listItems,
  listWarehouses,
  getBins,
  listLowStock,
  getStockDailyFlow,
  ledgerValueGaps,
} from '$server/services/stock.service';
import {
  listRecentMovementRows,
  resolveMovementAdmission,
  MovementError,
  type RecentMovementResponse,
} from '$server/services/stock-entries-read.service';
import { buildStockSeries } from '$server/services/stock.logic';

const SERIES_DAYS = 90;

export const load: PageServerLoad = async ({ locals, depends }) => {
  const ctx = await datasetCtx(locals, 'stock');
  if (isDenied(ctx)) return { stock: ctx }; // rendered by DataSource (spec 039)
  depends('stock:overview');

  const admission = await resolveMovementAdmission(locals, ctx);
  const [items, warehouses, bins, recentMovements, lowStock, flow, gaps] = await Promise.all([
    listItems(ctx, { includeArchived: false }),
    listWarehouses(ctx),
    getBins(ctx),
    // A failed recent card must not take the overview down: render it unavailable.
    listRecentMovementRows(ctx, admission).catch((e): RecentMovementResponse => {
      if (!(e instanceof MovementError)) throw e;
      return {
        surface: 'recent',
        projection: 'identity_only',
        rows: [],
        nextCursor: null,
        enrichmentAvailability: 'unavailable',
        reason: 'capacity_limit',
      };
    }),
    listLowStock(ctx),
    getStockDailyFlow(ctx, SERIES_DAYS),
    // Spec 144: items whose movements don't add up to their stock value. Advisory:
    // a failed or slow check must not take the overview down — show no warning instead.
    ledgerValueGaps(ctx).catch((e) => {
      console.error('[stock] ledgerValueGaps failed', e);
      return [];
    }),
  ]);

  const totalValuation = bins.reduce((sum, b) => sum + Number(b.qty) * Number(b.valuationRate), 0);

  const series = buildStockSeries(totalValuation, flow, SERIES_DAYS, new Date());

  return {
    stock: {
      series,
      seriesDays: SERIES_DAYS,
      totalValuation,
      itemCount: items.length,
      warehouseCount: warehouses.length,
      lowStock,
      recentMovements,
      gaps,
      hasData: items.length > 0 || warehouses.length > 0,
    },
  };
};
