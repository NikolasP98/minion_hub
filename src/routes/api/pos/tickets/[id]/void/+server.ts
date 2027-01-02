import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { isModuleEnabled } from '$server/services/modules.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { voidTicket } from '$server/services/pos.service';
import { VOID_PURPOSES } from '$lib/pos/void-window';
import { handlePosError, withoutBoundValues } from '../../../_errors';

/** `refund` says where the money went (spec 2026-10-13 I4); absent = cash.
 *  `neverArrived` names payments that never came in; `refund` covers the rest. */
const postSchema = z
  .object({
    refund: z.enum(['cash', 'credit', 'none']).optional(),
    neverArrived: z.array(z.uuid()).max(50).optional(),
    reason: z.string().optional(),
    /** The payments as the person saw them (`saleVoid.paymentsRevision`). Every screen sends it. */
    paymentsRevision: z.string().regex(/^[0-9a-f]{64}$/),
    /** Absent = the button on the page of a sale, the strictest case: day limit and reason. */
    purpose: z.enum(VOID_PURPOSES).default('page'),
    /** With `appointment`: the selected visit. Absent for a paid service without one. */
    bookingId: z.uuid().nullish(),
    preserveMissedVisit: z.literal(true).optional(),
  })
  .refine(
    (body) => !body.preserveMissedVisit || (body.purpose === 'appointment' && !!body.bookingId),
  );

/** POST /api/pos/tickets/:id/void */
export const POST: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'pos'))) throw error(404);
  await requireOrgCapability(locals, 'pos', 'manage');
  const body = await parseBody(request, postSchema);
  // It cancels appointments too, which the agenda asks this right for.
  if (body.purpose === 'appointment') await requireOrgCapability(locals, 'pos', 'edit');
  const actor = {
    id: ctx.profileId ?? null,
    name: locals.user?.displayName ?? locals.user?.email ?? null,
  };
  try {
    const ticket = await voidTicket(ctx, params.id!, actor, body);
    return json({ ok: true, ticket });
  } catch (e) {
    try {
      return handlePosError(e);
    } catch (unexpected) {
      throw withoutBoundValues(unexpected);
    }
  }
};
