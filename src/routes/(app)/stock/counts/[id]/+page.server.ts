import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { getCountOccurrence } from '$server/services/stock-physical-counts';
export const load: PageServerLoad = async ({ locals, params, depends }) => {
  const ctx = await datasetCtx(locals, 'stock');
  if (isDenied(ctx)) return { stock: ctx };
  depends('stock:counts');
  return { stock: { occurrence: await getCountOccurrence(ctx, params.id) } };
};
