import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { parseBody } from '$server/api/validate';
import { requireCostsAccess } from '$server/auth/costs-access';
import { createCost, listCosts } from '$server/services/finance-costs.service';
import { isDay } from '$lib/finance/cost-allocation';
import { costActor, costCall, costFields } from './_shared';

/** GET /api/finances/costs?from=YYYY-MM-DD&to=YYYY-MM-DD: the costs that touch those days. */
export const GET: RequestHandler = async ({ locals, url }) => {
  const ctx = await requireCostsAccess(locals);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!isDay(from) || !isDay(to) || from > to) throw error(400, 'from and to must be days');
  return costCall(async () => json(await listCosts(ctx, { from, to })));
};

export const POST: RequestHandler = async ({ locals, request }) => {
  const ctx = await requireCostsAccess(locals);
  const body = await parseBody(request, costFields);
  return costCall(async () =>
    json(await createCost(ctx, body, costActor(ctx, locals)), { status: 201 }),
  );
};
