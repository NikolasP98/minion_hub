import { and, eq, inArray } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { schedLinks, schedEventTypes } from '$server/db/pg-scheduling-schema';
import type { SchedEventType } from '$server/db/pg-scheduling-schema';
import { finProducts } from '$server/db/pg-finance-schema';
import { getSlotsForEventType } from './scheduling-slots.service';
import { createBooking, SlotUnavailableError } from './scheduling-bookings.service';
import type { SchedBooking } from '$server/db/pg-scheduling-schema';
import { isModuleEnabled } from './modules.service';
import { bumpDoorStat } from './doors.service';
import { siteLeadBookingContact } from './site-lead-intake.service';
import { upsertNotification } from './inbox/inbox.service';
import type { Attribution } from '$lib/doors/attribution';

/**
 * Public (unauthenticated) booking flow for /book/[slug].
 *
 * SECURITY BOUNDARY: there is no user session, so we resolve the owning org from
 * the link slug using a bypass-RLS read (getCoreDb runs as the rolbypassrls
 * `postgres` role). That single lookup reads only (slug → org_id). Every
 * subsequent read/write is routed through a CoreCtx for the resolved org, so the
 * forced per-table RLS policies still isolate it exactly like an authenticated
 * request — the slug only ever selects WHICH org, never grants cross-org access.
 *
 * Link slugs are unique per-org (not globally). For a single-org deployment this
 * is unambiguous; multi-org public hosting should namespace the slug (roadmap
 * R11). When multiple orgs share a slug we deterministically pick the oldest.
 */

export interface PublicLinkData {
  ctx: CoreCtx;
  link: {
    id: string;
    slug: string;
    title: string;
    description: string | null;
    resourceId: string | null;
  };
  eventTypes: SchedEventType[];
}

/** Resolve a public scheduling link by slug → org-scoped ctx + its public event types. */
export async function resolvePublicLink(
  slug: string,
  orgId?: string,
): Promise<PublicLinkData | null> {
  const db = getCoreDb();
  // Bypass-RLS lookup: slug → org. Active, unexpired links only.
  const matches = await db
    .select({
      id: schedLinks.id,
      orgId: schedLinks.orgId,
      slug: schedLinks.slug,
      title: schedLinks.title,
      description: schedLinks.description,
      eventTypeIds: schedLinks.eventTypeIds,
      resourceId: schedLinks.resourceId,
      active: schedLinks.active,
      expiresAt: schedLinks.expiresAt,
    })
    .from(schedLinks)
    .where(and(eq(schedLinks.slug, slug), orgId ? eq(schedLinks.orgId, orgId) : undefined));
  const now = Date.now();
  const link = matches
    .filter((l) => l.active && (!l.expiresAt || l.expiresAt.getTime() > now))
    .sort((a, b) => a.id.localeCompare(b.id))[0];
  if (!link) return null;

  const ctx: CoreCtx = { db, tenantId: link.orgId };
  if (!(await isModuleEnabled(ctx, 'scheduling'))) return null;

  // Org-scoped (RLS-enforced) read of the link's public, active event types.
  const eventTypes = link.eventTypeIds.length
    ? await withOrgCore(ctx, (tx) =>
        tx
          .select()
          .from(schedEventTypes)
          .where(
            and(
              eq(schedEventTypes.orgId, link.orgId),
              inArray(schedEventTypes.id, link.eventTypeIds),
              eq(schedEventTypes.active, true),
              eq(schedEventTypes.public, true),
            ),
          ),
      )
    : [];

  return {
    ctx,
    link: {
      id: link.id,
      slug: link.slug,
      title: link.title,
      description: link.description,
      resourceId: link.resourceId,
    },
    eventTypes,
  };
}

// A standalone service has no catalog price. Services created in the current
// Hub UI have a catalog row and must be explicitly priced at zero.
async function isSiteSessionType(resolved: PublicLinkData, eventTypeId: string) {
  const [service] = resolved.eventTypes;
  if (
    resolved.eventTypes.length !== 1 ||
    service?.id !== eventTypeId ||
    service.length !== 60 ||
    service.requiresConfirmation
  )
    return false;
  if (!service.productId) return true;

  const productId = service.productId;
  const [free] = await withOrgCore(resolved.ctx, (tx) =>
    tx
      .select({ id: finProducts.id })
      .from(finProducts)
      .where(
        and(
          eq(finProducts.id, productId),
          eq(finProducts.orgId, resolved.ctx.tenantId),
          eq(finProducts.active, true),
          eq(finProducts.unitPrice, '0'),
        ),
      )
      .limit(1),
  );
  return Boolean(free);
}

async function linkSlots(
  resolved: PublicLinkData,
  eventTypeId: string,
  from: Date,
  to: Date,
  alignSlotStarts = false,
) {
  const result = await getSlotsForEventType(resolved.ctx, eventTypeId, from, to, {
    pinnedResourceId: resolved.link.resourceId,
    alignSlotStarts,
  });
  return (
    result?.slots.map((s) => ({ start: s.start.toISOString(), end: s.end.toISOString() })) ?? null
  );
}

/** Public slot lookup for one event type behind a link. */
export async function publicSlots(slug: string, eventTypeId: string, from: Date, to: Date) {
  const resolved = await resolvePublicLink(slug);
  if (!resolved?.eventTypes.some((e) => e.id === eventTypeId)) return null;
  return linkSlots(resolved, eventTypeId, from, to);
}

export async function siteSessionSlots(
  slug: string,
  orgId: string,
  eventTypeId: string,
  from: Date,
  to: Date,
) {
  const resolved = await resolvePublicLink(slug, orgId);
  if (!resolved || !(await isSiteSessionType(resolved, eventTypeId))) return null;
  return linkSlots(resolved, eventTypeId, from, to, true);
}

async function notifyPublicBooking(ctx: CoreCtx, booking: SchedBooking) {
  try {
    await upsertNotification(ctx, {
      scope: 'role',
      orgId: ctx.tenantId,
      capability: 'scheduling:manage',
      kind: 'scheduling.booking.public',
      title: 'Nueva reserva en línea',
      href: '/scheduling/calendar',
      subjectType: 'scheduling_booking',
      subjectId: booking.id,
      dedupeKey: `public-booking:${booking.id}`,
    });
  } catch {
    // A failed inbox write must not turn a saved booking into a failed request.
    console.warn('[scheduling] could not notify about a public booking');
  }
}

export async function bookSiteSession(
  slug: string,
  orgId: string,
  eventTypeId: string,
  bookingRef: string,
  start: string,
) {
  const resolved = await resolvePublicLink(slug, orgId);
  if (!resolved || !(await isSiteSessionType(resolved, eventTypeId))) return null;
  const contact = await siteLeadBookingContact(resolved.ctx, bookingRef);
  if (!contact) return null;
  const booking = await createBooking(resolved.ctx, {
    uid: `site-session:${bookingRef}`,
    eventTypeId,
    start: new Date(start),
    attendeeName: contact.displayName,
    attendeeEmail: contact.email,
    attendeePhone: contact.phone,
    crmContactId: contact.id,
    strictContactReference: true,
    source: 'public_link',
    preferredResourceId: resolved.link.resourceId,
    alignSlotStarts: true,
  });
  if (booking.status !== 'accepted') throw new SlotUnavailableError();
  if (!booking.replayed)
    await bumpDoorStat(resolved.ctx, `book:${resolved.link.id}`, 'submissions');
  await notifyPublicBooking(resolved.ctx, booking);
  return booking;
}

export interface PublicBookInput {
  eventTypeId: string;
  start: string; // ISO
  name: string;
  email?: string | null;
  phone?: string | null;
  notes?: string | null;
  attribution?: Attribution | null;
}

/** Public booking creation behind a link. Returns the booking or null if invalid. */
export async function publicBook(
  slug: string,
  input: PublicBookInput,
): Promise<SchedBooking | null> {
  const resolved = await resolvePublicLink(slug);
  if (!resolved) return null;
  if (!resolved.eventTypes.some((e) => e.id === input.eventTypeId)) return null;
  // The door key is client-carried: pin it to the resolved link so one link's
  // bookings can never be credited to another's funnel.
  const attribution = input.attribution
    ? { ...input.attribution, door: `book:${resolved.link.id}` as const }
    : null;
  const booking = await createBooking(resolved.ctx, {
    eventTypeId: input.eventTypeId,
    start: new Date(input.start),
    attendeeName: input.name,
    attendeeEmail: input.email ?? null,
    attendeePhone: input.phone ?? null,
    notes: input.notes ?? null,
    source: 'public_link',
    preferredResourceId: resolved.link.resourceId,
    ...(attribution ? { metadata: { attribution }, firstTouch: attribution } : {}),
  });
  await bumpDoorStat(resolved.ctx, `book:${resolved.link.id}`, 'submissions');
  return booking;
}
