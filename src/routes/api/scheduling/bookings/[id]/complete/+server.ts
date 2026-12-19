import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireSchedulingRead } from '$server/auth/scheduling-read';
import { requireAuth } from '$server/auth/authorize';
import { parseBody } from '$server/api/validate';
import { isModuleEnabled } from '$server/services/modules.service';
import { BookingTransitionError } from '$server/services/scheduling-bookings.service';
import {
  CompletionStaleError,
  completeBooking,
  undoBookingCompletion,
  UndoCompletionError,
} from '$server/services/booking-completion.service';
import * as m from '$lib/paraglide/messages';
import { completionPreviewResponse } from './_preview';

const postSchema = z.object({
  /** From `GET` (the preview the person confirmed); missing ⇒ 409, never implied. */
  completionRevision: z.string().max(200).nullable().optional(),
  lines: z
    .array(
      z.object({
        itemId: z.string().min(1),
        qty: z.number().positive(),
        qtyConsumption: z.number().positive().nullable().optional(),
      }),
    )
    .nullable()
    .optional(),
  warehouseId: z.string().max(200).nullable().optional(),
  expectedCheckpointItems: z.array(z.uuid()).max(1000).optional(),
});

/**
 * GET /api/scheduling/bookings/[id]/complete — the completion preview: the
 * rows the dialog shows (open accruals + service defaults) and the
 * `completionRevision` binding them, read in one snapshot. Stock rows only for
 * callers who can already read stock (the old dialog's stock reads 404/403'd).
 */
export const GET: RequestHandler = async ({ locals, params }) =>
  completionPreviewResponse(locals, await requireSchedulingRead(locals), params.id!);

/**
 * POST /api/scheduling/bookings/[id]/complete { completionRevision, lines?, warehouseId? }
 * One transaction (`completeBooking`): under the stock gates and the booking
 * lock, a missing/stale revision answers 409 `completion_stale` before any
 * write; otherwise status → completed and the stock realize commit together. A
 * short bin still completes with a draft + `stockWarning`; a re-POST with a
 * fresh preview retries that exact draft. An unexpected failure rolls back all.
 */
export const POST: RequestHandler = async ({ locals, request, params }) => {
  requireAuth(locals); // capability gate is central: /api/scheduling → scheduling:edit
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'scheduling'))) throw error(403, 'scheduling module disabled');
  const b = await parseBody(request, postSchema);
  let r: Awaited<ReturnType<typeof completeBooking>>;
  try {
    r = await completeBooking(ctx, {
      bookingId: params.id!,
      completionRevision: b.completionRevision,
      lines: b.lines ?? null,
      warehouseId: b.warehouseId ?? null,
      ...(b.expectedCheckpointItems ? { expectedCheckpointItems: b.expectedCheckpointItems } : {}),
      actor: {
        id: ctx.profileId ?? null,
        name: locals.user?.displayName ?? locals.user?.email ?? null,
      },
    });
  } catch (e) {
    // The status owner refuses completing a closed booking (spec 116 FR-009).
    if (e instanceof BookingTransitionError || e instanceof CompletionStaleError)
      return json({ error: e.code, message: e.message }, { status: 409 });
    throw e;
  }
  if (!r) throw error(404, 'booking not found');
  const warning = r.stockWarning;
  const stockWarning =
    warning?.code === 'checkpoint_changed'
      ? { ...warning, message: m.sched_complete_checkpoint_changed() }
      : warning?.code === 'booking_date_required'
        ? { ...warning, message: m.sched_complete_booking_date_required() }
        : warning;
  return json({ ok: true, entryId: r.entry?.id ?? null, stockWarning });
};

/**
 * DELETE /api/scheduling/bookings/[id]/complete — "Deshacer completado": the
 * booking's stock issue is reversed and the visit goes back to the tray, its
 * package, or pending on its slot (`undoBookingCompletion`). The central gate
 * maps a DELETE to `scheduling:delete` (`pos:delete` under /api/pos): undoing a
 * confirmed movement is a stronger right than completing.
 */
export const DELETE: RequestHandler = async ({ locals, params }) => {
  requireAuth(locals);
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'scheduling'))) throw error(403, 'scheduling module disabled');
  try {
    const r = await undoBookingCompletion(ctx, {
      bookingId: params.id!,
      actor: {
        id: ctx.profileId ?? null,
        name: locals.user?.displayName ?? locals.user?.email ?? null,
      },
    });
    if (!r) throw error(404, 'booking not found');
    return json({ ok: true, ...r });
  } catch (e) {
    if (!(e instanceof UndoCompletionError)) throw e;
    const message =
      e.code === 'not_completed'
        ? m.sched_undo_complete_not_completed()
        : e.code === 'issued_at_sale'
          ? m.sched_undo_complete_issued_at_sale({ sale: e.detail.sale ?? '' })
          : e.code === 'counted_stock'
            ? m.sched_undo_complete_counted()
            : m.sched_undo_complete_stock_refused({ reason: e.detail.reason ?? '' });
    return json({ error: e.code, message }, { status: 409 });
  }
};
