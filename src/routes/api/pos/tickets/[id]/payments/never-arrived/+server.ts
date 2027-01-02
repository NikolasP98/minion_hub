import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { isModuleEnabled } from '$server/services/modules.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { markPaymentsNeverArrived } from '$server/services/pos/never-arrived';
import { handlePosError } from '../../../../_errors';

const postSchema = z.object({
  paymentIds: z.array(z.uuid()).min(1).max(50),
  reason: z.string().trim().max(200).optional(),
});

/** POST /api/pos/tickets/:id/payments/never-arrived — body `{ paymentIds, reason? }`.
 *  For a sale already voided without a refund: its payment never came in.
 *  Same permission as the void (`pos:manage`). */
export const POST: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'pos'))) throw error(404);
  await requireOrgCapability(locals, 'pos', 'manage');
  const body = await parseBody(request, postSchema);
  try {
    await markPaymentsNeverArrived(ctx, params.id!, {
      ...body,
      actor: {
        id: ctx.profileId ?? null,
        name: locals.user?.displayName ?? locals.user?.email ?? null,
      },
    });
    return json({ ok: true });
  } catch (e) {
    return handlePosError(e);
  }
};
