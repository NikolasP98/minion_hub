import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { stockCountReadV1 } from '$server/modules/stock-counts.capabilities';
export const load: PageServerLoad = async ({ locals, params, depends }) => {
  const ctx = await datasetCtx(locals, 'stock');
  if (isDenied(ctx)) return { stock: ctx };
  depends('stock:counts');
  return { stock: { occurrence: await stockCountReadV1.execute(ctx, params.id) } };
};
