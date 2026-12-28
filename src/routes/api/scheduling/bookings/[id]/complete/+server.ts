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
  completeBookings,
  undoBookingCompletion,
  UndoCompletionError,
  VisitRefusedError,
} from '$server/services/booking-completion.service';
import { hasOrgCapability } from '$server/services/rbac.service';
import { StockError } from '$server/services/stock.service';
import * as m from '$lib/paraglide/messages';
import { completionPreviewResponse } from './_preview';

const confirmedSchema = z.object({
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
const postSchema = confirmedSchema.extend({
  /** A visit: its services, each with its own confirmation. The fields above are then unused. */
  services: z
    .array(confirmedSchema.extend({ bookingId: z.uuid() }))
    .min(1)
    .max(50)
    .refine((all) => new Set(all.map((s) => s.bookingId.toLowerCase())).size === all.length, {
      message: 'a service is listed twice',
    })
    .optional(),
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
 * short bin still completes: what is left leaves and `stockWarning.items` says
 * what is missing; a re-POST with a fresh preview deducts nothing more. An
 * unexpected failure rolls back all.
 *
 * `{ services: [{ bookingId, …same fields }] }` completes a visit in that one
 * transaction (`completeBookings`): all or none. The 409 then carries the
 * `bookingId` that refused, and `stockWarnings` the short services by `bookingId`.
 */
export const POST: RequestHandler = async ({ locals, request, params }) => {
  requireAuth(locals); // capability gate is central: /api/scheduling → scheduling:edit
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'scheduling'))) throw error(403, 'scheduling module disabled');
  const b = await parseBody(request, postSchema);
  const id = params.id!;
  if (b.services && !b.services.some((s) => s.bookingId === id))
    throw error(400, 'the services do not include this booking');
  const actor = {
    id: ctx.profileId ?? null,
    name: locals.user?.displayName ?? locals.user?.email ?? null,
  };
  let results: Awaited<ReturnType<typeof completeBookings>>;
  try {
    results = await completeBookings(
      ctx,
      (b.services ?? [{ ...b, bookingId: id }]).map((s) => ({
        bookingId: s.bookingId,
        completionRevision: s.completionRevision,
        lines: s.lines ?? null,
        warehouseId: s.warehouseId ?? null,
        ...(s.expectedCheckpointItems
          ? { expectedCheckpointItems: s.expectedCheckpointItems }
          : {}),
        actor,
      })),
    );
  } catch (e) {
    if (e instanceof VisitRefusedError) return visitRefusal(locals, e);
    // The status owner refuses completing a closed booking (spec 116 FR-009).
    if (e instanceof BookingTransitionError || e instanceof CompletionStaleError)
      return json({ error: e.code, message: e.message }, { status: 409 });
    throw e;
  }
  const done = results.filter((r) => r !== null);
  if (!done.length) throw error(404, 'booking not found');
  // Everyone who completes is told what was left. Anything else about stock needs stock access.
  const stockVisible =
    !results.some((r) => r?.stockWarning) || (await hasOrgCapability(locals, 'stock', 'view'));
  const stockWarnings = results.flatMap((r, i) => {
    const warning = r?.stockWarning;
    if (!warning) return [];
    const bookingId = b.services?.[i]?.bookingId ?? id;
    if (!stockVisible && warning.code === 'negative_stock') {
      const { code, items, detail } = warning;
      const message = items
        ? warning.message
        : `insufficient stock for ${detail?.item}: ${detail?.onHand} available`;
      return [{ bookingId, code, message, ...(items ? { items } : { detail }) }];
    }
    const message =
      warning.code === 'checkpoint_changed'
        ? m.sched_complete_checkpoint_changed()
        : warning.code === 'booking_date_required'
          ? m.sched_complete_booking_date_required()
          : warning.message;
    return [{ ...warning, message, bookingId }];
  });
  return json({
    ok: true,
    entryId: done.find((r) => r.entry)?.entry?.id ?? null,
    stockWarning: stockWarnings[0] ?? null,
    stockWarnings,
  });
};

/** Which service refused the visit and why; the stock reason only for callers who can read stock. */
async function visitRefusal(locals: App.Locals, { bookingId, cause }: VisitRefusedError) {
  // A count posted since the dialog opened: the person must look again, like any other change.
  if (cause.code === 'checkpoint_changed')
    return json({ error: 'completion_stale', bookingId }, { status: 409 });
  if (!(cause instanceof StockError))
    return json({ error: cause.code, message: cause.message, bookingId }, { status: 409 });
  const show = await hasOrgCapability(locals, 'stock', 'view');
  return json(
    {
      error: 'completion_blocked',
      bookingId,
      reason: cause.code,
      ...(show ? { message: cause.message } : {}),
    },
    { status: 409 },
  );
}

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
