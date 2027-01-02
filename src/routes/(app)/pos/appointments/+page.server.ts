import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import {
  listResources,
  listEventTypes,
  listEventKinds,
  getResourceSchedules,
} from '$server/services/scheduling.service';
import { listProductCategories } from '$server/services/pos-categories.service';
import { listPendingSchedulingLines } from '$server/services/pos-accounts.service';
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

/** View perm (`pos.appointments:view`) is enforced centrally by the root layout
 *  guard (MODULE_SUBRESOURCES). The pos+scheduling composite module-toggle 404
 *  is enforced centrally by the (app) route hook guard now (routing-
 *  simplification spec S2 — `/pos/appointments` maps to the `posAppointments`
 *  composite manifest entry) — this load only fetches the tab's data. */
// Server-rendered (hub load-speed F5 pilot): the first HTML carries the page, not an empty shell.
// TODO(handoff): the calendar grid paints from the server but its appointment blocks appear only
// after hydration (positioned in the browser), and the unscheduled tray is awaited, not streamed
// (every read here took <25 ms on the QA stack; stream it if production shows it slow). Ledger:
// minion-meta proposals/2026-11-22-hub-first-document-ssr.md § F5 pilot.
export const ssr = true;

export const load: PageServerLoad = async ({ locals, depends, url, cookies }) => {
  const ctx = await datasetCtx(locals, 'pos');
  if (isDenied(ctx)) return { pos: ctx }; // rendered by DataSource in +page.svelte (spec 039)
  depends('pos:appointments');
  // The calendar IS scheduling data: read it through the scheduling handle (spec 039). A role
  // without scheduling view gets that dataset's marker for the whole composite page.
  const sched = await datasetCtx(locals, 'scheduling');
  if (isDenied(sched)) return { pos: sched };
  const stk = await datasetCtx(locals, 'stock');
  const crm = await datasetCtx(locals, 'crm');

  // The org timezone rides on the resources, exactly like /scheduling/calendar —
  // the two calendars must resolve the SAME window for the same ?view/?date.
  const resources = await listResources(sched);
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
  // The DATA-LOAD window is wider than the rendered view for week (4 ISO
  // weeks, one behind the focused date) and month (the 42-cell grid padded a
  // week either side) so infinite scrolling already has a week loaded
  // ahead/behind on first render (day view: unchanged, 1 day).
  const { from, to } = calendarLoadWindow(day, view, orgTz);

  const activeResources = resources.filter((r) => r.active);
  const [eventTypes, kinds, schedules] = await Promise.all([
    listEventTypes(sched),
    listEventKinds(sched),
    getResourceSchedules(
      sched,
      activeResources.map((r) => r.id),
    ),
  ]);

  // These three are mutually independent (none consumes another's result) —
  // run them concurrently instead of three sequential round trips.
  const [{ bookings, invoices, accrualSummaries, tagOptions, closures }, categories, pending] =
    await Promise.all([
      // pos/stock/crm slices of the window come through THEIR handles (a denied one degrades its slice).
      loadCalendarWindow(sched, locals, {
        from,
        to,
        eventTypes,
        pos: true,
        foreign: { pos: ctx, stock: stk, crm },
      }),
      // The same column's VALUE list — previewed when the operator hovers the
      // `category` option in the calendar's colour picker. Fail-soft for the
      // same reason the colours in `loadPosCalendarWindow` are (a missing POS
      // module must not cost the grid).
      listProductCategories(ctx).catch(() => []),
      // Paid-but-unscheduled service lines for the drag-in tray. Fail-soft:
      // the calendar must render even if POS is off or the read fails.
      listPendingSchedulingLines(ctx, { limit: 200 }).catch(() => []),
    ]);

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
    pos: {
      day,
      orgTz,
      ...(bookingLifecycleEnabled(sched.tenantId) ? { bookingLifecycle: true } : {}),
      calendarScope: calendarWindowScope(sched.tenantId, orgTz),
      view,
      pageView,
      phoneHint,
      viewInUrl,
      /** Event-scope registry + every tag present on a shown event — the filter's options. */
      tagOptions,
      bookings,
      closures,
      invoices,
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
         *  them, exactly like `/pos/appointments/new`'s own load does it, or
         *  forcing a non-assignee always answers 409. */
        resourceIds: e.resourceIds,
        /** Both are event-colour sources (see `booking-color.ts`). */
        color: e.color,
        kindId: e.kindId,
      })),
      /** Org event kinds with their colours — the `kind` colour source. `name`
       *  is only for the picker's value preview; the resolver never reads it. */
      kinds: kinds.map((k) => ({ id: k.id, name: k.name, color: k.color, isDefault: k.isDefault })),
      /** `fin_product_categories` for the org — the `category` source's values. */
      categories: categories.map((c) => ({ name: c.name, color: c.color })),
      stockEnabled: locals.moduleStates?.stock ?? true,
      accrualSummaries,
      pending: pending.map((p) => ({ ...p, submittedAt: p.submittedAt.toISOString() })),
    },
  };
};
