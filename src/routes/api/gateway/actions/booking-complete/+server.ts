import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { parseBody } from '$server/api/validate';
import { requireAssistantCapability, agentActor } from '../../_shared/action-auth';
import { BookingTransitionError } from '$server/services/scheduling-bookings.service';
import {
  CompletionStaleError,
  completeBooking,
  previewCompletion,
  VisitRefusedError,
} from '$server/services/booking-completion.service';
import { stockWarningFor } from '$server/services/stock-shortage';

const bodySchema = z.object({
  confirm: z.boolean(),
  bookingId: z.string().min(1).max(200),
  /** Echo of `preview.completionRevision`; required on confirm:true. */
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
});

/**
 * POST /api/gateway/actions/booking-complete?agentId=personal-<uuid>[&orgId=]
 * body: { confirm, bookingId, completionRevision?, lines?, warehouseId? }
 *
 * confirm:false — returns the booking's proposed consumption (following the
 * quantity sold, `sold` says why) and the
 * `completionRevision` that binds it, for the agent to relay.
 * confirm:true — must echo that revision: `completeBooking` refuses a missing
 * or stale one (409 `completion_stale`, nothing written; preview again), then
 * marks the booking completed and realizes the stock in one transaction. A
 * short bin still completes: what is left leaves and stockWarning names the rest.
 *
 * Without stock:view the booking completes the same way and the reply carries
 * `stockVisible: false` in place of stock details (as `completionPreviewResponse`),
 * except what was short: name, needed, left, deducted and missing.
 */
export const POST: RequestHandler = async ({ locals, url, request }) => {
  const { ctx, principalId, capabilities } = await requireAssistantCapability(
    locals,
    url,
    'scheduling',
    'edit',
  );
  const stockRows = capabilities.can('stock', 'view');
  const b = await parseBody(request, bodySchema);

  if (!b.confirm) {
    const preview = await previewCompletion(ctx, b.bookingId, { stockRows });
    if (!preview) throw error(404, 'booking not found');
    if (!stockRows) {
      const { bookingId, title: bookingTitle, status, completionRevision } = preview;
      // No empty list: echoed back as `lines: []` it would confirm "nothing used".
      return json({
        preview: {
          action: 'booking-complete',
          bookingId,
          bookingTitle,
          status,
          completionRevision,
          stockVisible: false,
        },
      });
    }
    return json({
      preview: {
        action: 'booking-complete',
        bookingId: preview.bookingId,
        bookingTitle: preview.title,
        status: preview.status,
        completionRevision: preview.completionRevision,
        accruals: preview.accruals,
        sold: preview.sold,
      },
    });
  }

  let r: Awaited<ReturnType<typeof completeBooking>>;
  try {
    r = await completeBooking(ctx, {
      bookingId: b.bookingId,
      completionRevision: b.completionRevision,
      lines: b.lines ?? null,
      warehouseId: b.warehouseId ?? null,
      actor: await agentActor(principalId),
    });
  } catch (e) {
    if (e instanceof VisitRefusedError)
      return json(
        { error: 'completion_blocked', ...(stockRows ? { message: e.message } : {}) },
        { status: 409 },
      );
    if (e instanceof CompletionStaleError && !stockRows) e = new CompletionStaleError();
    if (e instanceof BookingTransitionError || e instanceof CompletionStaleError)
      return json({ error: e.code, message: e.message }, { status: 409 });
    throw e;
  }
  if (!r) throw error(404, 'booking not found');
  const stockWarning = stockWarningFor(r.stockWarning, stockRows);
  if (!stockRows)
    return json({ ok: true, stockVisible: false, ...(stockWarning ? { stockWarning } : {}) });
  return json({
    ok: true,
    entryId: r.entry?.id ?? null,
    realized: r.realized,
    stockWarning,
  });
};
