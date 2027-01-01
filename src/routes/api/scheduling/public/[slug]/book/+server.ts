import { BookingClosedError } from '$server/scheduling/booking-closures';
import * as m from '$lib/paraglide/messages';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { z } from 'zod';
import { parseBody } from '$server/api/validate';
import { siteLeadBookingOrg } from '$server/auth/site-lead-intake';
import { bookSiteSession, publicBook } from '$server/services/scheduling-public.service';
import { throwIfStockBusy } from '../../../_errors';
import { SlotUnavailableError } from '$server/services/scheduling-bookings.service';
import { attributionSchema } from '$lib/doors/attribution';
import { checkRateLimit } from '$server/auth/rate-limit';

// Unauthenticated, unlimited write otherwise: every booking inserts a CRM
// contact (ensureCrmContact) per new phone/email, so an unthrottled caller
// could flood a tenant's CRM. Keyed on IP + slug so hammering one link
// doesn't also lock out bookings on a different link from the same NAT'd IP.
const PUBLIC_BOOK_LIMIT = 10;

// Unauthenticated endpoint — validation here is the only trust boundary, so it's
// stricter than the internal booking route (bounded strings, real email format).
const publicBookSchema = z.object({
  eventTypeId: z.string().min(1).max(200),
  start: z
    .string()
    .min(1)
    .max(60)
    .refine((v) => !Number.isNaN(new Date(v).getTime()), 'invalid start'),
  name: z.string().trim().min(1).max(200),
  // '' / null / undefined -> null (matches the old `b.email ? String(b.email) : null` guard).
  email: z.preprocess(
    (v) => (v ? v : null),
    z.string().trim().toLowerCase().email().max(320).nullable().optional(),
  ),
  phone: z.preprocess((v) => (v ? v : null), z.string().trim().max(40).nullable().optional()),
  notes: z.preprocess((v) => (v ? v : null), z.string().max(2000).nullable().optional()),
  attribution: attributionSchema.optional(),
});

/** Public, unauthenticated booking creation behind a scheduling-link slug. */
const siteSessionSchema = z.strictObject({
  eventTypeId: z.uuid(),
  bookingRef: z.uuidv4(),
  start: z.iso.datetime(),
});

export const POST: RequestHandler = async (event) => {
  const { params, request } = event;
  let ip = 'unknown';
  try {
    ip = event.getClientAddress();
  } catch {
    // unavailable in some test/adapter contexts
  }
  if (!checkRateLimit(`public-book:${ip}:${params.slug}`, PUBLIC_BOOK_LIMIT)) {
    throw error(
      429,
      'Too many booking attempts from this address — please wait a minute and try again.',
    );
  }
  try {
    const siteOrg = siteLeadBookingOrg(request);
    if (siteOrg) {
      const input = await parseBody(request, siteSessionSchema);
      const session = await bookSiteSession(
        params.slug!,
        siteOrg,
        input.eventTypeId,
        input.bookingRef,
        input.start,
      );
      if (!session) throw error(404, 'link or service not found');
      return json(
        { ok: true, eventTypeId: session.eventTypeId, start: session.startTime.toISOString() },
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    const b = await parseBody(request, publicBookSchema);
    const booking = await publicBook(params.slug!, {
      eventTypeId: b.eventTypeId,
      start: b.start,
      name: b.name,
      email: b.email ?? null,
      phone: b.phone ?? null,
      notes: b.notes ?? null,
      attribution: b.attribution ?? null,
    });
    if (!booking) throw error(404, 'link or service not found');
    return json({ ok: true, uid: booking.uid, status: booking.status });
  } catch (e) {
    if (e instanceof BookingClosedError)
      throw error(409, { message: m.sched_agenda_closed_client(), code: e.code });
    if (e instanceof SlotUnavailableError) throw error(409, 'slot unavailable');
    throwIfStockBusy(e);
    throw e;
  }
};
