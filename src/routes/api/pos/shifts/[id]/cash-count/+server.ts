import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { isModuleEnabled } from '$server/services/modules.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { recordShiftCashCount } from '$server/services/pos.service';
import { handlePosError } from '../../../_errors';

const postSchema = z.object({ counted: z.record(z.string(), z.number().finite()) });

/** POST /api/pos/shifts/:id/cash-count — the real cash count of a shift an
 *  automatic close left owed (spec 148 S2). Counting a register after the fact is
 *  the shift-level privilege: `pos:manage`, like closing someone else's shift. */
export const POST: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'pos'))) throw error(404);
  await requireOrgCapability(locals, 'pos', 'manage');
  // A malformed id is an unknown shift, not a database error.
  if (!z.string().uuid().safeParse(params.id).success) throw error(404);
  const body = await parseBody(request, postSchema);
  try {
    const shift = await recordShiftCashCount(ctx, params.id!, {
      counted: body.counted,
      actor: {
        id: ctx.profileId ?? null,
        name: locals.user?.displayName ?? locals.user?.email ?? null,
      },
    });
    return json({ ok: true, shift });
  } catch (e) {
    return handlePosError(e);
  }
};
