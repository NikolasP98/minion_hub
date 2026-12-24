import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { parseBody } from '$server/api/validate';
import { requireCostsAccess } from '$server/auth/costs-access';
import { saveCostTypes } from '$server/services/finance-costs.service';
import { costActor, costCall } from '../_shared';

const typesSchema = z.object({
  types: z
    .array(
      z.object({
        id: z.string().min(1).max(60).optional(),
        label: z.string().max(60),
        kind: z.enum(['fixed', 'variable']),
        enabled: z.boolean(),
      }),
    )
    .max(40),
});

/** PUT /api/finances/costs/types: replaces the whole list. */
export const PUT: RequestHandler = async ({ locals, request }) => {
  const ctx = await requireCostsAccess(locals);
  const { types } = await parseBody(request, typesSchema);
  return costCall(async () => json(await saveCostTypes(ctx, types, costActor(ctx, locals))));
};
