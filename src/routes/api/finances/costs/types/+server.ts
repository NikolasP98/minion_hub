import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { parseBody } from '$server/api/validate';
import { requireCostsAccess } from '$server/auth/costs-access';
import { saveCostTypes } from '$server/services/finance-costs.service';
import { costActor, costCall } from '../_shared';

const type = z.object({
  id: z.string().min(1).max(60),
  label: z.string().max(60),
  kind: z.enum(['fixed', 'variable']),
  enabled: z.boolean(),
});
const typesSchema = z.object({
  /** The list as the form got it: a save over someone else's change is refused. */
  loaded: z.array(type).max(40),
  types: z.array(type.partial({ id: true })).max(40),
});

/** PUT /api/finances/costs/types: replaces the whole list. */
export const PUT: RequestHandler = async ({ locals, request }) => {
  const ctx = await requireCostsAccess(locals);
  const { loaded, types } = await parseBody(request, typesSchema);
  return costCall(async () =>
    json(await saveCostTypes(ctx, loaded, types, costActor(ctx, locals))),
  );
};
