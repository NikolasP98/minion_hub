import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { listEventTypes, listResources } from '$server/services/scheduling.service';
import { loadCalendarWindow } from '$server/services/calendar-window.service';
import {
  listBookedClients,
  listUnbookedClients,
} from '$server/services/appointment-journey.service';
import { appointmentJourneyEnabled } from '$server/services/appointment-journey-config';
import { ownerFilter } from '$server/services/rbac.service';
import { bookingDayCutoff } from '$lib/components/scheduling/booking-lifecycle';
import {
  calendarLoadWindow,
  calendarWindowScope,
  schedulingTimeZone,
  todayIn,
} from '$lib/components/scheduling/calendar-window';

/** Test page: one appointment from booking to receipt. Same data handles as `/pos/appointments`;
 *  the view permission and the pos+scheduling module gate are enforced centrally for this path. */
export const load: PageServerLoad = async ({ locals, depends }) => {
  const ctx = await datasetCtx(locals, 'pos');
  if (isDenied(ctx)) return { journey: ctx };
  if (!appointmentJourneyEnabled(ctx.tenantId)) throw error(404, 'Not found');
  depends('pos:journey');
  const sched = await datasetCtx(locals, 'scheduling');
  if (isDenied(sched)) return { journey: sched };
  const [stock, crm] = await Promise.all([datasetCtx(locals, 'stock'), datasetCtx(locals, 'crm')]);

  const [resources, eventTypes] = await Promise.all([listResources(sched), listEventTypes(sched)]);
  const orgTz = schedulingTimeZone(resources);
  const day = todayIn(orgTz);
  const from = bookingDayCutoff(new Date(), orgTz) ?? new Date();
  const window = calendarLoadWindow(day, 'week', orgTz);
  const [calendar, booked, unbooked] = await Promise.all([
    loadCalendarWindow(sched, locals, {
      ...window,
      eventTypes,
      pos: true,
      foreign: { pos: ctx, stock, crm },
    }),
    listBookedClients(sched, from),
    listUnbookedClients(crm, { from, ownerId: await ownerFilter(locals, 'crm') }),
  ]);

  return {
    journey: {
      day,
      orgTz,
      calendarScope: calendarWindowScope(sched.tenantId, orgTz),
      bookings: calendar.bookings,
      closures: calendar.closures,
      clients: [...booked, ...unbooked.clients],
      nextOffset: unbooked.nextOffset,
      resources: resources
        .filter((r) => r.active)
        .map((r) => ({ id: r.id, name: r.name, color: r.color })),
      eventTypes: eventTypes.map((e) => ({
        id: e.id,
        title: e.title,
        productId: e.productId ?? null,
        active: e.active,
        length: e.length,
        price: e.price,
        currency: e.currency,
        resourceIds: e.resourceIds,
        color: e.color,
        kindId: e.kindId,
      })),
    },
  };
};
