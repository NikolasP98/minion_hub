import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { parseBody } from '$server/api/validate';
import { requireCostsAccess } from '$server/auth/costs-access';
import { isModuleVisibleForKind } from '$lib/org-kind';
import { isModuleEnabled } from '$server/services/modules.service';
import { setSalesSource } from '$server/services/finance-costs.service';
import { costActor, costCall } from '../_shared';

const source = z.enum(['invoices', 'till']);
const month = z.string().max(7);
const choiceSchema = z.object({
  source,
  from: month,
  /** The list as the form got it: a choice over someone else's change is refused. */
  expected: z.array(z.object({ from: month, source, taxRate: z.number().optional() })).max(1200),
});

/** PUT /api/finances/costs/sales-source: where the sales of the result come from, from a month on. */
export const PUT: RequestHandler = async ({ locals, request }) => {
  const ctx = await requireCostsAccess(locals);
  const choice = await parseBody(request, choiceSchema);
  // locals.moduleStates is only filled for pages.
  const tillOn =
    isModuleVisibleForKind('pos', locals.orgKind) && (await isModuleEnabled(ctx, 'pos'));
  return costCall(async () =>
    json(await setSalesSource(ctx, choice, tillOn, costActor(ctx, locals))),
  );
};
