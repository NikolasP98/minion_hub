/**
 * Calendar view/window arithmetic shared by `/scheduling/calendar` and
 * `/pos/appointments` (and by their `+page.server.ts` loads).
 *
 * All day math runs on `YYYY-MM-DD` strings through `Date.UTC`, so it is
 * timezone-free: the only place a real instant is produced is the server load,
 * which resolves the window with `zonedDayWindow(first, last, orgTz)` — a
 * half-open `[start of first day, start of the day AFTER the last)` window.
 * That is the inclusive-range contract for a TIMESTAMP column with day bounds:
 * the bound's type decides, so `<= to` (midnight) would drop the last day.
 */

import { zonedDayWindow } from '$lib/components/dashboard/date-range/url';
import { instantDateKey } from '$lib/time/zoned';

export type CalendarView = 'day' | 'week' | 'month' | 'agenda';

/** `agenda` is a PRESENTATION of the week window, not a window of its own: every
 *  day-math function below treats it exactly as `week`, so a surface can switch
 *  to it (and back) without re-fetching. `BookingCalendar` only enables it when
 *  its `features.agenda` flag is on, and renders `week` otherwise. */
export const CALENDAR_VIEWS = ['day', 'week', 'month', 'agenda'] as const;

/** Front-desk default on both calendars (owner directive 2026-09-14; the
 *  work-week view was retired 2026-09-25 in favour of a configurable
 *  `weekDays` column count). */
export const DEFAULT_CALENDAR_VIEW: CalendarView = 'week';
export const DEFAULT_SCHEDULING_TIME_ZONE = 'America/Lima';

/**
 * Existing organization-calendar policy: `listResources` is name-ordered and
 * the first active resource owns the shared calendar timezone.
 */
export function schedulingTimeZone(
  resources: ArrayLike<{ active?: boolean | null; timezone?: string | null }>,
): string {
  return (
    Array.from(resources).find((resource) => resource.active)?.timezone ??
    DEFAULT_SCHEDULING_TIME_ZONE
  );
}

/**
 * Collision-safe authority token captured with a calendar seed and recomputed
 * from the active client scope. Missing canonical organization identity fails
 * closed rather than inheriting data from the cache's previous tenant.
 */
export function calendarWindowScope(
  organizationId: string | null | undefined,
  timeZone: string | null | undefined,
): string | null {
  if (!organizationId?.trim() || !timeZone?.trim()) return null;
  return JSON.stringify([organizationId, timeZone]);
}

/** What `?view=` on a calendar PAGE may name: a grid view, or one of the other
 *  data views the page offers (owner ask 2026-10-02: a view switcher on the
 *  calendars). `table`/`board` keep the week data window. */
export type CalendarPageView = CalendarView | 'table' | 'board';
export const CALENDAR_PAGE_VIEWS = [...CALENDAR_VIEWS, 'table', 'board'] as const;
export function parseCalendarPageView(
  value: string | null,
  fallback: CalendarView = DEFAULT_CALENDAR_VIEW,
): CalendarPageView {
  return value === 'table' || value === 'board' ? value : parseCalendarView(value, fallback);
}
/** The GRID view a page view resolves to — what sizes the data window. */
export function calendarViewOf(
  view: CalendarPageView,
  fallback: CalendarView = DEFAULT_CALENDAR_VIEW,
): CalendarView {
  return view === 'table' || view === 'board' ? fallback : view;
}

const DAY_MS = 86_400_000;

function toUtcMs(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, (m ?? 1) - 1, d ?? 1);
}

function toDayString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function isCalendarView(value: string | null): value is CalendarView {
  return value != null && (CALENDAR_VIEWS as readonly string[]).includes(value);
}

/** `?view=workweek` was the pre-2026-09-25 URL value for the work-week view,
 *  now retired in favour of `week` + a configurable `weekDays` column count.
 *  Bookmarks/shares carrying it still resolve, onto `week`, rather than
 *  silently falling back to the default. */
export function parseCalendarView(
  value: string | null,
  fallback: CalendarView = DEFAULT_CALENDAR_VIEW,
): CalendarView {
  if (value === 'workweek') return 'week';
  return isCalendarView(value) ? value : fallback;
}

/** `?date=` is only honoured when it is a real `YYYY-MM-DD`; else the fallback. */
export function parseCalendarDate(value: string | null, fallback: string): string {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback;
}

/** Monday of the ISO week containing `day`. */
function mondayOf(day: string): number {
  const ms = toUtcMs(day);
  const isoOffset = (new Date(ms).getUTCDay() + 6) % 7; // Sun=6, Mon=0
  return ms - isoOffset * DAY_MS;
}

/** The ordered `YYYY-MM-DD` columns a view renders for a focused date
 *  (`agenda` shares `week`'s Monday-anchored seven). */
export function calendarDays(day: string, view: CalendarView): string[] {
  if (view === 'day') return [day];
  if (view === 'month') return monthGridDays(day);
  const start = mondayOf(day);
  return Array.from({ length: 7 }, (_, i) => toDayString(start + i * DAY_MS));
}

/** Prev/next steps one day in day view, one whole month in month view, and one
 *  whole week otherwise. */
export function shiftCalendarDate(day: string, view: CalendarView, delta: number): string {
  if (view === 'day') return toDayString(toUtcMs(day) + delta * DAY_MS);
  if (view === 'month') return shiftCalendarMonth(day, delta);
  return toDayString(toUtcMs(day) + delta * 7 * DAY_MS);
}

/** Today as a `YYYY-MM-DD` calendar date in `tz` (never `toISOString()`). */
export function todayIn(tz: string, now: Date = new Date()): string {
  return instantDateKey(now, tz);
}

/** First of the month, `delta` months from `day`'s month (year rolls over). */
export function shiftCalendarMonth(day: string, delta: number): string {
  const [y, m] = day.split('-').map(Number);
  return toDayString(Date.UTC(y, (m ?? 1) - 1 + delta, 1));
}

/** Monday-first 42-cell (6 week) grid for the month containing `day` — the
 *  window the calendar date-picker renders, including the leading/trailing
 *  days of the adjacent months that fill out the first/last row. */
export function monthGridDays(day: string): string[] {
  const [y, m] = day.split('-').map(Number);
  const first = Date.UTC(y, (m ?? 1) - 1, 1);
  const lead = (new Date(first).getUTCDay() + 6) % 7; // Sun=6, Mon=0
  const start = first - lead * DAY_MS;
  return Array.from({ length: 42 }, (_, i) => toDayString(start + i * DAY_MS));
}

/** The compact booking shape `BookingCalendar` renders. */
export interface CalendarBooking {
  id: string;
  resourceId: string;
  eventTypeId: string;
  /** ISO instant. */
  start: string;
  /** ISO instant. */
  end: string;
  status: string;
  attendeeName: string | null;
  attendeePhone?: string | null;
  /** Internal note (`sched_bookings.notes`) — read-only in the hover card; the
   *  detail drawer owns editing it. */
  notes?: string | null;
  /** Booking's own service product, if it overrides the event type's — already on
   *  the POS payload; the "complete" flow reads it off the box. */
  productId?: string | null;
  /** The client this booking belongs to — the identity a MERGE demands both
   *  sides share (`booking-groups.ts`), falling back to `attendeeName`. */
  partyId?: string | null;
  /** `metadata.groupId`: bookings sharing it on one resource are ONE merged
   *  visit and render as a single box. See `booking-groups.ts`. */
  groupId?: string | null;
  /** `metadata.groupSeq`: order inside the merged visit (0 = lead). Absent on
   *  legacy #369 rows, which order by start instead. */
  groupSeq?: number | null;
  /** `metadata.groupLength`: the member's ORIGINAL minutes, restored when it
   *  leaves the visit — the hover card shows it, since every member of a
   *  container shares the container's time range. */
  groupLength?: number | null;
  /** A follow-up that references a paid treatment (`metadata.followUpOf`). */
  checkup?: boolean;
  /** Spec 139: a reminder follow-up is open for this booking ("Por reconfirmar"); derived, not a status. */
  reconfirm?: boolean;
  /** Own event tags plus the client's (`contact`) and service's (`product`) — for dots + filters. */
  tags?: CalendarBookingTag[];
  /** Effective event kind (`booking.kindId ?? eventType.kindId`, null → org
   *  default) — a colour source for the block/sliver. See `booking-color.ts`. */
  kindId?: string | null;
  /** The product category NAME (`fin_products.category`, the org-unique key)
   *  of the booking's product, else its service's — the value the `category`
   *  subcolumn groups on. Same resolution as `categoryColor`. */
  category?: string | null;
  /** Colour of the service's product category (`fin_product_categories.color`),
   *  resolved server-side because `fin_products.category` is only plain text. */
  categoryColor?: string | null;
  /** A non-void POS ticket line charged this booking — anchored on the line's
   *  `booking_id`, not the loaded window (POS calendar only; absent elsewhere). */
  paid?: boolean;
  /** How the service is settled (the drawer's rule: grant → plan → cash). */
  funding?: 'cash' | 'grant' | 'plan';
  /** The non-void tickets that charged this booking (POS calendar only). */
  tickets?: {
    id: string;
    humanId: string | null;
    /** The sale's product lines (spec 120); absent on older payloads. */
    products?: SoldProduct[];
  }[];
}

/** A product line of a sale that charged a visit. */
export interface SoldProduct {
  description: string;
  qty: number;
  total: number;
}

/** Products sold with a visit: the product lines of every sale that charged
 *  one of its bookings, each sale counted once. One row per sale line. */
export function productsForVisit(
  members: ReadonlyArray<Pick<CalendarBooking, 'tickets'>>,
): SoldProduct[] {
  const seen = new Set<string>();
  const out: SoldProduct[] = [];
  for (const m of members)
    for (const t of m.tickets ?? []) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(...(t.products ?? []));
    }
  return out;
}

export interface CalendarBookingTag {
  id: string;
  name: string;
  color: string | null;
  origin: 'own' | 'contact' | 'product';
}

/** A submitted POS ticket on the calendar — the money moment of a treatment. */
export interface CalendarInvoice {
  id: string;
  humanId: string | null;
  /** ISO instant the ticket was submitted (= paid). */
  at: string;
  total: number;
  currency: string;
  customerName: string | null;
  lines: { id: string; description: string; bookingId: string | null }[];
}

export interface CalendarResource {
  id: string;
  name: string;
  color?: string | null;
}

/**
 * The instant window a view's data load must query, INCLUSIVE of both the first
 * and the last rendered day, resolved in the org's business timezone.
 *
 * `listBookings` compares `startTime` with `lte`, so the half-open upper bound
 * (`start of the day AFTER the last`) is handed over as the last instant before
 * it — a bare midnight `to` would drop every booking on the final column, and a
 * UTC day window would drop a 19:30 Lima appointment.
 */
export function calendarInstantWindow(
  day: string,
  view: CalendarView,
  tz: string,
): { days: string[]; from: Date; to: Date } {
  const days = calendarDays(day, view);
  const window = zonedDayWindow(days[0], days[days.length - 1], tz);
  return { days, from: window.from!, to: new Date(window.to!.getTime() - 1) };
}

/**
 * The DATA-LOAD day range for a view's initial SSR fetch — wider than the
 * rendered columns (`calendarDays`) for week/month, so infinite scrolling
 * already has a week loaded ahead and behind on first render. Day view is
 * unaffected (still just the one day).
 *
 * Week: 4 ISO weeks anchored one week behind the focused date —
 * `Monday(day) − 7d` through `Monday(day) + 27d` inclusive (28 days = weeks
 * W-1, W, W+1, W+2).
 *
 * Month: the 42-cell month grid plus one week of padding on each side (8
 * Monday-anchored rows), so scrolling/paging the grid a week in either
 * direction never renders an unloaded cell.
 */
export function calendarLoadDays(day: string, view: CalendarView): string[] {
  if (view === 'day') return [day];
  if (view === 'month') {
    const grid = monthGridDays(day);
    const start = toUtcMs(grid[0]) - DAY_MS * 7;
    return Array.from({ length: grid.length + 14 }, (_, i) => toDayString(start + i * DAY_MS));
  }
  const start = mondayOf(day) - DAY_MS * 7;
  return Array.from({ length: 28 }, (_, i) => toDayString(start + i * DAY_MS));
}

/** Explicit cache visibility for every route-level calendar presentation. */
export function calendarCacheRange(
  day: string,
  pageView: CalendarPageView,
): { first: string; last: string; prefetch: boolean } {
  const view = calendarViewOf(pageView);
  if (pageView === 'day') return { first: day, last: day, prefetch: false };
  if (pageView === 'agenda' || pageView === 'table' || pageView === 'board') {
    const days = calendarLoadDays(day, view);
    return { first: days[0], last: days.at(-1)!, prefetch: false };
  }
  const days = calendarDays(day, view);
  return { first: days[0], last: days.at(-1)!, prefetch: true };
}

/** Twin of `calendarInstantWindow`, resolving the wider `calendarLoadDays` range. */
export function calendarLoadWindow(
  day: string,
  view: CalendarView,
  tz: string,
): { days: string[]; from: Date; to: Date } {
  const days = calendarLoadDays(day, view);
  const window = zonedDayWindow(days[0], days[days.length - 1], tz);
  return { days, from: window.from!, to: new Date(window.to!.getTime() - 1) };
}

/** An agenda closure as the calendar draws it (spec 147). `groupSize` counts the
 *  whole group (every day closed by the same action), not just the loaded window. */
export interface CalendarClosure {
  id: string;
  groupId: string;
  groupSize: number;
  start: string;
  end: string;
  reason: string;
}

/** The closure a time span runs into, if any. One that only touches its edge does not count. */
export function closureOver(
  closures: readonly CalendarClosure[],
  span: { start: string; end: string } | null,
): CalendarClosure | null {
  if (!span) return null;
  const [from, to] = [Date.parse(span.start), Date.parse(span.end)];
  return closures.find((c) => from < Date.parse(c.end) && to > Date.parse(c.start)) ?? null;
}
