import { error } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireAuth } from '$server/auth/authorize';
import { isModuleEnabled } from '$server/services/modules.service';
import { completionPreviewResponse } from '../../../../scheduling/bookings/[id]/complete/_preview';
import {
  DELETE as schedulingUndo,
  POST as schedulingComplete,
} from '../../../../scheduling/bookings/[id]/complete/+server';

/**
 * POST /api/pos/appointments/[id]/complete — the scheduling handler under the
 * POS path: the central gate maps `/api/pos` writes to `pos:edit` (reads to
 * `pos:view`), so a cashier can close an appointment from the POS calendar
 * without a scheduling role. Same preview, body and response as the scheduling
 * route.
 */
export const GET: RequestHandler = async ({ locals, params, url }) => {
  requireAuth(locals); // read gate is central: /api/pos → pos:view
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'scheduling'))) throw error(403, 'scheduling module disabled');
  return completionPreviewResponse(locals, ctx, params.id!, url);
};
export const POST: RequestHandler = (event) => schedulingComplete(event);
/** Undo a completion from the POS calendar; the central gate asks `pos:delete`. */
export const DELETE: RequestHandler = (event) => schedulingUndo(event);
