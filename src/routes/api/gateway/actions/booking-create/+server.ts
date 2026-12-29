import { BookingClosedError } from '$server/scheduling/booking-closures';
import * as m from '$lib/paraglide/messages';
import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { SENSITIVE_FIELD_LEVEL } from '$lib/permissions';
import { maskPii } from '$lib/pii';
import { parseBody } from '$server/api/validate';
import { throwIfStockBusy } from '../../../scheduling/_errors';
import { requireAssistantCapability } from '../../_shared/action-auth';
import {
  BookingConflictError,
  createBooking,
  previewAssistantBooking,
  SlotUnavailableError,
} from '$server/services/scheduling-bookings.service';

const bodySchema = z.object({
  confirm: z.boolean(),
  eventTypeId: z.string().min(1).max(200),
  start: z.coerce.date(),
  attendeeName: z.string().max(500).nullable().optional(),
  attendeeEmail: z.string().max(500).nullable().optional(),
  attendeePhone: z.string().max(500).nullable().optional(),
  notes: z.string().max(20_000).nullable().optional(),
  crmContactId: z.string().max(200).nullable().optional(),
  resourceId: z.string().max(200).nullable().optional(),
});

/**
 * POST /api/gateway/actions/booking-create?agentId=personal-<uuid>[&orgId=]
 * body: { confirm, eventTypeId, start, attendeeName?, attendeeEmail?, attendeePhone?,
 *         notes?, crmContactId?, resourceId? }
 *
 * confirm:false runs the native slot and identity preflight without creating a
 * contact, booking, status log, event or accrual. The preview resolves service,
 * resource and optional contact names plus the resource timezone; it reports
 * availability:'available-at-preview' and reservesSlot:false. Confirmation
 * repeats preflight in the write transaction, so a preview is no reservation.
 * Nonexistent, foreign or deleted explicit crmContactId values fail with 409 rather
 * than falling back to phone/email; absent contact ids resolve/create only on
 * confirmation. Unavailable slots also return 409.
 *
 * A confirmed repeat (same contact, else phone; same service and start) returns the
 * existing booking with `replayed: true` instead of booking again: the gateway gives up
 * after 30 s and the model may call again. Notes are not compared: a retry with reworded
 * notes is still a replay, the stored notes stay, and the booking carries
 * `notesNotApplied: true`. The same key with another name, email, phone or requested
 * resource is a 409 naming the existing booking.
 *
 * Uses internal-booking rules (bypasses minimum notice and the rolling booking
 * window, still checks availability and conflicts). Preview email/phone are
 * masked according to the resolved principal's scheduling field level.
 */
export const POST: RequestHandler = async ({ locals, url, request }) => {
  const { ctx, capabilities } = await requireAssistantCapability(
    locals,
    url,
    'scheduling',
    'create',
  );
  const b = await parseBody(request, bodySchema);

  try {
    const input = {
      eventTypeId: b.eventTypeId,
      start: b.start,
      attendeeName: b.attendeeName ?? null,
      attendeeEmail: b.attendeeEmail ?? null,
      attendeePhone: b.attendeePhone ?? null,
      notes: b.notes ?? null,
      crmContactId: b.crmContactId ?? null,
      preferredResourceId: b.resourceId ?? null,
      strictContactReference: true,
      source: 'internal' as const,
      bypassRules: true,
    };
    if (!b.confirm) {
      const preview = await previewAssistantBooking(ctx, input);
      if (capabilities.fieldLevel('scheduling') < SENSITIVE_FIELD_LEVEL) {
        preview.attendeeEmail = preview.attendeeEmail ? maskPii(preview.attendeeEmail) : null;
        preview.attendeePhone = preview.attendeePhone ? maskPii(preview.attendeePhone) : null;
      }
      return json({ preview: { action: 'booking-create', ...preview } });
    }
    const booking = await createBooking(ctx, { ...input, replayDuplicate: true });
    if (!booking.replayed) return json({ booking });
    // A replay returns a row this caller did not write: never echo notes it did not send.
    const { notes, clientNote: _clientNote, ...replayed } = booking;
    return json({ booking: booking.notesNotApplied ? replayed : { ...replayed, notes } });
  } catch (e) {
    if (e instanceof BookingClosedError)
      throw error(409, { message: m.sched_agenda_closed_client(), code: e.code });
    if (e instanceof SlotUnavailableError) throw error(409, 'slot unavailable');
    if (e instanceof BookingConflictError) throw error(409, e.message);
    throwIfStockBusy(e);
    throw e;
  }
};
