import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { listCountOccurrences, listCountSchedules } from '$server/services/stock-physical-counts';
import { listItems, listWarehouses } from '$server/services/stock.service';
export const load: PageServerLoad = async ({ locals, depends }) => {
  const ctx = await datasetCtx(locals, 'stock');
  if (isDenied(ctx)) return { stock: ctx };
  depends('stock:counts');
  return {
    stock: {
      orgId: ctx.tenantId,
      occurrences: await listCountOccurrences(ctx),
      schedules: await listCountSchedules(ctx),
      warehouses: await listWarehouses(ctx),
      items: (await listItems(ctx, { includeArchived: false })).filter((i) => i.isStockItem),
    },
  };
};
