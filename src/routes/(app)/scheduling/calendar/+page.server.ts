import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import {
  listResources,
  listEventTypes,
  listEventKinds,
  getResourceSchedules,
} from '$server/services/scheduling.service';
import { listProductCategories } from '$server/services/pos-categories.service';
import { loadCalendarWindow } from '$server/services/calendar-window.service';
import { bookingLifecycleEnabled } from '$server/services/booking-lifecycle-config';
import {
  DEFAULT_CALENDAR_VIEW,
  calendarLoadWindow,
  parseCalendarDate,
  parseCalendarView,
  parseCalendarPageView,
  calendarViewOf,
  calendarWindowScope,
  schedulingTimeZone,
  todayIn,
} from '$lib/components/scheduling/calendar-window';

/** View perm (`scheduling.calendar:view`) and the module toggle are enforced
 *  centrally by the (app) route guard — this load only fetches the tab's data.
 *
 *  Since spec 2026-09-27 S3 this page renders the SAME `BookingCalendar` as
 *  `/pos/appointments` off the SAME window read (`loadCalendarWindow`), so the
 *  two calendars can no longer drift: identical window arithmetic, identical
 *  booking projection, identical tag/colour resolution. `pos: false` drops the
 *  POS-only halves (submitted tickets + stock-accrual chips). */
export const load: PageServerLoad = async ({ locals, depends, url, parent, cookies }) => {
  const ctx = await datasetCtx(locals, 'scheduling');
  if (isDenied(ctx)) return { scheduling: ctx }; // rendered by DataSource (spec 039)
  depends('scheduling:data');
  // Foreign slices of the window (colours, tags) come through THEIR handles; denied => degraded.
  const pos = await datasetCtx(locals, 'pos');
  const stock = await datasetCtx(locals, 'stock');
  const crm = await datasetCtx(locals, 'crm');

  // Reuse the (app) layout's already-loaded preferences bundle (no extra query).
  const { preferences } = await parent();
  const calendarPrefs = preferences.preferences.calendar as
    { showInheritedTags?: boolean } | undefined;
  const showInheritedTags = calendarPrefs?.showInheritedTags ?? true;

  // The org timezone rides on the resources, exactly like /pos/appointments —
  // the two calendars must resolve the SAME window for the same ?view/?date.
  const resources = await listResources(ctx);
  const orgTz = schedulingTimeZone(resources);

  // Phones open on the day view unless the URL names one (cookie mirrors the client media query).
  const phoneHint = cookies.get('hub_phone') === '1';
  const viewInUrl = url.searchParams.has('view');
  const fallbackView = phoneHint ? 'day' : DEFAULT_CALENDAR_VIEW;
  const pageView = parseCalendarPageView(url.searchParams.get('view'), fallbackView);
  // Table and board need the wide default window whatever the device (their cache
  // marks the loaded week as complete), so the phone fallback never sizes it.
  const view = calendarViewOf(pageView);
  const day = parseCalendarDate(url.searchParams.get('date'), todayIn(orgTz));
  const { from, to } = calendarLoadWindow(day, view, orgTz);

  // `?staff=`/`?kind=` only SEED the page's client-side filters (deep links and
  // bookmarks keep working); the window read is never narrowed by them, so
  // toggling a filter costs no round trip.
  const staffParam = url.searchParams.get('staff');
  const staff = staffParam ? staffParam.split(',').filter(Boolean) : [];
  const kindId = url.searchParams.get('kind');

  const activeResources = resources.filter((r) => r.active);
  const [eventTypes, kinds, schedules] = await Promise.all([
    listEventTypes(ctx),
    listEventKinds(ctx),
    getResourceSchedules(
      ctx,
      activeResources.map((r) => r.id),
    ),
  ]);

  const { bookings, tagOptions, closures } = await loadCalendarWindow(ctx, locals, {
    from,
    to,
    eventTypes,
    pos: false,
    foreign: { pos, stock, crm },
  });

  // The `category` colour source's VALUE list (previewed in the colour picker).
  // Fail-soft for the same reason POS's is: a missing POS module must never
  // cost the operator the calendar.
  const categories = isDenied(pos) ? [] : await listProductCategories(pos).catch(() => []);

  // Off-hours shading envelope per resource: weekday → [earliest open, latest
  // close] in minutes, from the weekly (date-less) rules. Single-date overrides
  // are ignored here — the shade marks the usual working window.
  const toMin = (hhmm: string) => {
    const [h, mm] = hhmm.split(':').map(Number);
    return (h ?? 0) * 60 + (mm ?? 0);
  };
  const hours: Record<string, Partial<Record<number, [number, number]>>> = {};
  activeResources.forEach((r, i) => {
    if (!schedules[i]) return; // no schedule at all → unknown, not closed
    const week: Partial<Record<number, [number, number]>> = {};
    for (const rule of schedules[i]?.rules ?? []) {
      if (rule.date) continue;
      for (const d of rule.days) {
        const prev = week[d];
        const open = toMin(rule.startTime);
        const close = toMin(rule.endTime);
        week[d] = prev ? [Math.min(prev[0], open), Math.max(prev[1], close)] : [open, close];
      }
    }
    hours[r.id] = week;
  });

  return {
    scheduling: {
      day,
      orgTz,
      ...(bookingLifecycleEnabled(ctx.tenantId) ? { bookingLifecycle: true } : {}),
      calendarScope: calendarWindowScope(ctx.tenantId, orgTz),
      view,
      pageView,
      phoneHint,
      viewInUrl,
      staff,
      kindId,
      showInheritedTags,
      /** Event-scope registry + every tag present on a shown event — the filter's options. */
      tagOptions,
      bookings,
      closures,
      resources: activeResources.map((r) => ({ id: r.id, name: r.name, color: r.color })),
      hours,
      eventTypes: eventTypes.map((e) => ({
        id: e.id,
        title: e.title,
        productId: e.productId ?? null,
        active: e.active,
        length: e.length,
        /** Catalog list price (`fin_products.unit_price` through `productId`) and
         *  the org currency — the create tray's Services table Price column. */
        price: e.price,
        currency: e.currency,
        /** The service's assignees — the create tray's Team picker is limited to
         *  them, or forcing a non-assignee always answers 409. */
        resourceIds: e.resourceIds,
        /** Both are event-colour sources (see `booking-color.ts`). */
        color: e.color,
        kindId: e.kindId,
      })),
      /** Org event kinds with their colours — the `kind` colour source AND the
       *  toolbar's kind filter. */
      kinds: kinds.map((k) => ({ id: k.id, name: k.name, color: k.color, isDefault: k.isDefault })),
      /** `fin_product_categories` for the org — the `category` source's values. */
      categories: categories.map((c) => ({ name: c.name, color: c.color })),
    },
  };
};
