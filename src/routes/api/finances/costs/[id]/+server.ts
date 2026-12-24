import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { parseBody } from '$server/api/validate';
import { requireCostsAccess } from '$server/auth/costs-access';
import { requireOrgCapability } from '$server/services/rbac.service';
import { updateCost, voidCost } from '$server/services/finance-costs.service';
import { costActor, costCall, costFields } from '../_shared';

const patchSchema = z.object({
  typeId: costFields.shape.typeId.optional(),
  cadence: costFields.shape.cadence.optional(),
  amount: costFields.shape.amount.optional(),
  coversFrom: costFields.shape.coversFrom.optional(),
  coversTo: z.string().max(10).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
  updatedAt: z.iso.datetime(),
});

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await requireCostsAccess(locals);
  const { updatedAt, ...patch } = await parseBody(request, patchSchema);
  return costCall(async () =>
    json(await updateCost(ctx, params.id!, patch, new Date(updatedAt), costActor(ctx, locals))),
  );
};

/** Marks the cost removed; the row and its history stay. */
export const DELETE: RequestHandler = async ({ locals, params }) => {
  const ctx = await requireCostsAccess(locals);
  await requireOrgCapability(locals, 'finance', 'delete');
  return costCall(async () => {
    await voidCost(ctx, params.id!, costActor(ctx, locals));
    return json({ ok: true });
  });
};
