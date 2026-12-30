<script lang="ts">
  import ClosureConfirmationDialog from '$lib/components/scheduling/kit/ClosureConfirmationDialog.svelte';
  import { withClosureConfirmation } from '$lib/components/scheduling/kit/closure-confirmation';

  let closureDialog: ClosureConfirmationDialog;

  import { rememberView } from '$lib/shell/remember-view.svelte';
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import {
    CalendarDays,
    ChevronDown,
    ChevronRight,
    Plus,
    Check,
    X,
    UserX,
    ShoppingCart,
    GripVertical,
    Eye,
    Receipt,
    ReceiptText,
    Scissors,
    Split,
    Trash2,
    Ban,
  } from 'lucide-svelte';
  import { onDestroy, untrack } from 'svelte';
  import { invalidate, goto, replaceState } from '$lib/navigation';
  import { page } from '$app/state';
  import {
    PageHeader,
    Button,
    Badge,
    ContextMenu,
    iconSizes,
    type ContextMenuItem,
  } from '$lib/components/ui';
  import { PageShell, Sheet } from '$lib/components/ui/foundations';
  import { phone } from '$lib/state/ui/phone.svelte';
  import CalendarAddButton from '$lib/components/scheduling/CalendarAddButton.svelte';
  import CollapsibleFilters from '$lib/components/data-table/CollapsibleFilters.svelte';
  import { isFilterActive } from '$lib/components/data-table/filters';
  import { getShiftDialogs } from '$lib/components/pos/shift-dialogs-context';
  import { shiftEntry } from '$lib/components/pos/shift-entry';
  import { navConfig } from '$lib/nav/nav-config.svelte';
  import { posPendingWork } from '$lib/nav/pos-pending';
  import { getAreaItems } from '$lib/nav/modules';
  import { canViewPath } from '$lib/access/can.svelte';
  import * as m from '$lib/paraglide/messages';
  import ConsumptionConfirmDialog from '$lib/components/scheduling/ConsumptionConfirmDialog.svelte';
  import type { CompleteResult } from '$lib/components/scheduling/consumption-lines';
  import BookingCalendar, {
    CALENDAR_DROP_MIME,
    type CalendarAnchor,
  } from '$lib/components/scheduling/BookingCalendar.svelte';
  import BookingDetailDrawer from '$lib/components/scheduling/BookingDetailDrawer.svelte';
  import { ConfirmDialog } from '$lib/components/ui/foundations';
  import {
    eventServiceRows,
    calendarMenuEntries,
    cancelPaidTickets,
    voidRefusalKey,
    type CalendarMenuEntry,
    type EventMenuDetail,
  } from '$lib/components/scheduling/calendar-context-menu';
  import { payableEventFrom, type PayableEvent } from '$lib/components/scheduling/visit';
  import BookingCreateDrawer, {
    type BookingCreateTarget,
  } from '$lib/components/scheduling/BookingCreateDrawer.svelte';
  import type { CreatedBooking } from '$lib/components/scheduling/AppointmentForm.svelte';
  import TagFilter from '$lib/components/tags/TagFilter.svelte';
  import {
    calendarCacheRange,
    calendarLoadDays,
    calendarWindowScope,
    type CalendarPageView,
    type CalendarView,
  } from '$lib/components/scheduling/calendar-window';
  import DataView from '$lib/components/data-view/DataView.svelte';
  import FilterToolbar from '$lib/components/data-table/FilterToolbar.svelte';
  import { createBookingFilter } from '$lib/components/scheduling/kit/booking-filter.svelte';
  import { createBookingLifecycleDay } from '$lib/components/scheduling/kit/booking-lifecycle-day.svelte';
  import {
    isInactiveMemberStatus,
    type BookingBox,
  } from '$lib/components/scheduling/booking-groups';
  import BookingTable from '$lib/components/scheduling/BookingTable.svelte';
  import BookingBoard from '$lib/components/scheduling/BookingBoard.svelte';
  import { isLiveBookingStatus } from '$lib/components/scheduling/booking-lifecycle';
  import { createBookingCustomValues } from '$lib/components/scheduling/kit/booking-custom-values.svelte';
  import { mondayOf } from '$lib/components/scheduling/runway';
  import { visibleTagOptions } from '$lib/components/scheduling/tag-filter-range';
  import { createCalendarWindowCache } from '$lib/components/scheduling/kit/window-cache.svelte';
  import { createSettledDay } from '$lib/components/scheduling/kit/settled-day.svelte';
  import { readBookingDeepLink } from '$lib/components/scheduling/kit/booking-deep-link.svelte';
  import { createBookingMover } from '$lib/components/scheduling/kit/booking-mover';
  import {
    createCalendarPrefs,
    knownStaff,
  } from '$lib/components/scheduling/kit/calendar-prefs.svelte';
  import { canAct } from '$lib/access/can.svelte';
  import { reopenClosure } from '$lib/components/scheduling/kit/closures';
  import { formatDate, formatMoney } from '$lib/utils/format';
  import { toastError, toastSuccess } from '$lib/state/ui/toast.svelte';
  import { groupPendingLines } from '$lib/components/pos/pending-groups';
  import { matchEventTypes, sequentialSlots } from '$lib/components/pos/pending-schedule';
  import { instantDateKey } from '$lib/time/zoned';
  import { resolveCalendarInstant } from '$lib/components/scheduling/calendar-time';
  import { dispatchSellChargeHandoff } from '$lib/components/pos/sell-charge-handoff';
  import VoidRefundChoice, { type RefundChoice } from '$lib/components/pos/VoidRefundChoice.svelte';
  import { refusalBody, refusalMessage } from '$lib/components/scheduling/kit/write-refusal';

  /** Bottom room so the last row clears the "+" (56) and the assistant launcher (48 + 3 gaps). */
  const FAB_ROOM = '--cal-fab-room:calc(56px + 48px + 3 * 12px + env(safe-area-inset-bottom, 0px))';

  type PageData = Granted<LoadedPageData['pos']>;
  let { data }: { data: PageData } = $props();

  /** Every booking mutation here can move a sold line between "pending" and
   *  "scheduled" (book, cancel, no-show, drawer edits), so the /pos layout's
   *  Accounts badge (`pos:pending`) refreshes together with the grid. */
  async function refresh(): Promise<void> {
    await Promise.all([invalidate('pos:appointments'), invalidate('pos:pending')]);
  }

  // ── Week cache for the calendar's infinite scrolling ──────────────────────
  // The runway scrolls through a year without navigating, so the grid's data
  // can't be "whatever the last load fetched" any more. `createCalendarWindowCache`
  // (kit) keeps one payload per ISO week: `reconcile` admits same-scope SSR
  // seed data, visible-range commands fetch missing neighbours through
  // `GET /api/pos/appointments`, and distant weeks are dropped so an hour of
  // scrolling can't grow the tab without bound.
  type WindowPayload = Pick<
    PageData,
    'bookings' | 'invoices' | 'accrualSummaries' | 'tagOptions' | 'closures'
  >;

  const winCache = createCalendarWindowCache<WindowPayload>({
    fetchWindow: async (from, to, signal) => {
      const res = await fetch(`/api/pos/appointments?from=${from}&to=${to}`, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { calendarScope, ...payload } = (await res.json()) as WindowPayload & {
        calendarScope: string | null;
      };
      return { calendarScope, payload };
    },
    merge: (parts) => {
      const bookings: WindowPayload['bookings'] = [];
      const invoices: WindowPayload['invoices'] = [];
      const accruals = new Map<string, WindowPayload['accrualSummaries'][number]>();
      const tags = new Map<string, WindowPayload['tagOptions'][number]>();
      const closures = new Map<string, WindowPayload['closures'][number]>();
      for (const week of parts) {
        bookings.push(...week.bookings);
        invoices.push(...week.invoices);
        for (const c of week.closures) closures.set(c.id, c);
        for (const a of week.accrualSummaries) accruals.set(a.sourceId, a);
        for (const t of week.tagOptions) if (!tags.has(t.id)) tags.set(t.id, t);
      }
      return {
        bookings,
        invoices,
        accrualSummaries: [...accruals.values()],
        tagOptions: [...tags.values()],
        closures: [...closures.values()],
      };
    },
  });
  onDestroy(winCache.dispose);
  /** What the calendar renders: the union of the loaded weeks. */
  const cal = $derived(winCache.data);

  /** The calendar's last reported visible range — what "near the screen" means
   *  for the toolbar's tag filter (kept at page level: it isn't a cache
   *  concern, `window-cache.svelte.ts` tracks its own copy for eviction). */
  let visibleFirst = $state('');
  let visibleLast = $state('');
  /** The calendar settled on a new visible range (and on init). */
  function onRange(first: string, last: string) {
    visibleFirst = first;
    visibleLast = last;
    winCache.setVisibleRange(first, last, { prefetch: true });
  }

  function seedWindow(current: PageData): Map<string, WindowPayload> {
    const out = new Map<string, WindowPayload>();
    const bucket = (day: string) => {
      const key = mondayOf(day);
      let week = out.get(key);
      if (!week) {
        // These are window-wide lists; merge deduplicates them across buckets.
        week = {
          bookings: [],
          invoices: [],
          accrualSummaries: current.accrualSummaries,
          tagOptions: current.tagOptions,
          closures: [],
        };
        out.set(key, week);
      }
      return week;
    };
    for (const booking of current.bookings)
      bucket(instantDateKey(new Date(booking.start), current.orgTz)).bookings.push(booking);
    for (const invoice of current.invoices)
      bucket(instantDateKey(new Date(invoice.at), current.orgTz)).invoices.push(invoice);
    for (const c of current.closures ?? [])
      bucket(instantDateKey(new Date(c.start), current.orgTz)).closures.push(c);
    return out;
  }

  let reconciledGeneration = '';
  $effect(() => {
    const current = data;
    const activeOrgId = page.data.activeOrgId;
    const generation = JSON.stringify([
      activeOrgId,
      current.calendarScope,
      current.pageView,
      current.day,
    ]);
    untrack(() => {
      const mutationRefresh = reconciledGeneration === generation;
      reconciledGeneration = generation;
      winCache.reconcile({
        activeScope: calendarWindowScope(activeOrgId, current.orgTz),
        seedScope: current.calendarScope,
        seedRange: calendarLoadDays(current.day, current.view),
        seed: seedWindow(current),
      });
      if (!mutationRefresh) {
        const range = calendarCacheRange(current.day, current.pageView);
        visibleFirst = range.first;
        visibleLast = range.last;
        winCache.setVisibleRange(range.first, range.last, { prefetch: range.prefetch });
      }
      // Day's sole visible week is fully covered by its new seed. Other views
      // may retain on-screen weeks outside the refreshed server window. Keep
      // the runway's measured range on a same-route refresh; resetting it to
      // `data.day` would refresh the week the page first loaded instead.
      if (mutationRefresh && current.view !== 'day') winCache.refetchVisible();
    });
  });

  // ── Per-viewer calendar prefs (colour sources, week-days stepper, the
  // invoiced/scheduled split) — `calendar-prefs.svelte.ts` (kit). The 'pos'
  // namespace resolves to the exact keys these shipped with:
  // `hub-pos-calendar-color-block`, `hub-pos-calendar-color-sliver`,
  // `hub-pos-calendar-week-days`, `hub-pos-calendar-split`.
  const prefs = createCalendarPrefs('pos');

  // ── Staff filter — the persisted per-viewer selection SHARED with
  // /scheduling/calendar (`prefs.staff`, one localStorage key), pruned to staff
  // that still exist. Day view draws one column per resource, so it narrows the
  // columns as well as the boxes; week/month, table and board are not
  // resource-aware, so the bookings are filtered too. Empty = all.
  const staff = $derived(knownStaff(prefs.staff, data.resources));
  const visibleResources = $derived(
    staff.size === 0 ? data.resources : data.resources.filter((r) => staff.has(r.id)),
  );

  // Toolbar tag filter (own, client and service tags) — session-local, empty = all.
  let tagFilter = $state<Set<string>>(new Set());
  const filtered = $derived(
    cal.bookings.filter(
      (b) =>
        (staff.size === 0 || staff.has(b.resourceId)) &&
        (tagFilter.size === 0 || b.tags?.some((t) => tagFilter.has(t.id))),
    ),
  );
  /** Optimistic status (owner ask 2026-09-29 — "let's try to go optimist on
   *  the UI feedback"): mapped through `mover.statusOf` so a cancel/no-show
   *  paints the calendar and the container's active-member derivation before
   *  the PATCH resolves, reverting on failure. */
  const visibleBookings = $derived(
    filtered.map((b) => ({ ...b, status: mover.statusOf(b.id, b.status) })),
  );

  type Booking = PageData['bookings'][number];

  /** The booking whose detail drawer is open — same surface as /scheduling. */
  // POS capabilities gate this surface (owner 2026-09-20: cashiers schedule
  // unlinked appointments here without a scheduling role); the calls go through
  // /api/pos/appointments*, which the central gate maps to pos:create/edit.
  const canSchedule = $derived(canAct('pos', 'edit') || canAct('pos', 'create'));
  /** Spec 147: closing the agenda is booking work (central gate: scheduling:create OR pos:create). */
  const canClose = $derived(canAct('scheduling', 'create') || canAct('pos', 'create'));
  let detailId = $state<string | null>(null);
  /** Set by the calendar's "Mover a…": the drawer opens on the time editor. */
  let detailReschedule = $state(false);
  // Deep link (spec 139): `?booking=<id>` opens that appointment once (kit reader) —
  // where `bookingHref()` sends viewers who cannot open the scheduling calendar.
  /** Hydrating the server-rendered page runs the first URL write before the router starts, and
   *  kit's `replaceState` then throws; retry once on the next task (as the view override below). */
  function replaceUrl(params: URLSearchParams) {
    const write = () => replaceState(`?${params}`, page.state);
    try {
      write();
    } catch {
      setTimeout(write, 0);
    }
  }
  readBookingDeepLink({
    searchParams: () => page.url.searchParams,
    open: (id) => (detailId = id),
    replaceUrl,
  });

  /**
   * The focused day per the URL, which the calendar's runway moves with a
   * shallow replace — so it runs AHEAD of `data.day` (the day the last load
   * ran for). Everything that builds a link or a prefilled form reads this;
   * reading `data.day` after a scroll would send the operator back to whatever
   * week the page was loaded on. `settled-day.svelte.ts` (kit) owns the
   * workaround; see its doc comment for why this isn't just `page.url`.
   */
  const settled = createSettledDay({
    pageDay: () => data.day,
    view: () => view,
    replaceUrl,
  });
  const currentDay = $derived(settled.currentDay);
  const localDay = (iso: string) => instantDateKey(new Date(iso), data.orgTz);
  /** What the filter popover lists: tags on the bookings currently ON SCREEN
   *  (`visibleFirst..visibleLast` is the calendar's visible range, not the
   *  wider loaded window; day view = the day itself) plus the selected ones. */
  const filterTagOptions = $derived.by(() =>
    visibleTagOptions({
      options: cal.tagOptions,
      bookings: cal.bookings,
      range:
        view === 'day'
          ? { first: currentDay, last: currentDay }
          : visibleFirst && visibleLast
            ? { first: visibleFirst, last: visibleLast }
            : null,
      selected: tagFilter,
      dayOf: localDay,
    }),
  );

  /** Where the week runway last settled (HC-016): the grid is unmounted while
   *  Table/Board show, so the page keeps its first visible day + time-axis
   *  offset and hands them back on the next mount. Page-local, never URL or
   *  storage state — `?date=` keeps meaning the settled day. A date
   *  navigation invalidates it (the runway re-anchors on the new day). */
  let calAnchor = $state<CalendarAnchor | undefined>(undefined);

  /** View + focused date live in the URL, so refresh and Back both behave. */
  function navigate(next: { view?: CalendarPageView; date?: string }) {
    if (next.date !== undefined) calAnchor = undefined;
    const params = new URLSearchParams({
      view: next.view ?? viewNow,
      date: next.date ?? currentDay,
    });
    return goto(`?${params}`, { keepFocus: true, noScroll: true });
  }

  /** The runway settled on a new week: mirror it in `?date=` with a SHALLOW
   *  replace. A `goto` here would re-run the load on every settled scroll —
   *  exactly the latency the runway exists to remove. */
  const replaceDate = settled.replaceDate;

  /** Empty grid space → the create TRAY with the snapped slot prefilled (owner
   *  2026-09-26: no whole new page for this). `/pos/appointments/new` stays a
   *  route for deep links and bookmarks; nothing in the grid navigates to it. */
  function newAt(day: string, time: string, resourceId: string | null) {
    createTarget = { day, time, resourceId };
  }

  /** The create tray's open state IS its prefill: `null` = closed. */
  let createTarget = $state<BookingCreateTarget | null>(null);

  /** Booked in the tray: close, refresh the grid, and settle on the created
   *  day exactly like the standalone route's redirect does. */
  async function onCreated(booking: CreatedBooking) {
    createTarget = null;
    const day = localDay(booking.startTime);
    await refresh();
    if (day !== currentDay) await navigate({ date: day });
  }

  /** One custom-column store for the grid, the table and the board. */
  const customValues = createBookingCustomValues();
  $effect(() => {
    void customValues.load();
  });
  /** Which data view is on: the grid, or the table/board over the same rows. */
  const pageView = $derived(
    data.pageView === 'table' || data.pageView === 'board' ? data.pageView : 'calendar',
  );

  // ── ONE filter for all three views — see kit/booking-filter.svelte.ts ──
  // `resources` is the FULL staff list, not `visibleResources`: it feeds the
  // "Personal" filter's own option list, which must never narrow to whatever
  // is currently selected (that would make unpicked staff unreachable).
  const lifecycleDay = createBookingLifecycleDay(
    () => data.bookingLifecycle === true,
    () => data.orgTz,
  );
  const bookingFilter = createBookingFilter({
    bookings: () => visibleBookings,
    resources: () => data.resources,
    eventTypes: () => data.eventTypes,
    timeZone: () => data.orgTz,
    lifecycleToday: () => lifecycleDay.day,
    customValues,
  });
  const shownBookings = $derived(bookingFilter.shown);
  /** Live filters shown on the collapsed "Filters" trigger below 768px (SCHED's count without staff/kind). */
  const activeFilterCount = $derived(
    Object.values(bookingFilter.filters).filter(isFilterActive).length +
      (bookingFilter.advanced ? 1 : 0) +
      (tagFilter.size ? 1 : 0),
  );

  // ── Phone layout (spec 145) ──
  // Seeded from the server's cookie hint so SSR and first paint agree, then follows the media query.
  // svelte-ignore state_referenced_locally
  let compact = $state(data.phoneHint ?? false);
  $effect(() => {
    compact = phone.current;
  });
  const compactCalendar = $derived(compact && pageView === 'calendar');
  /** A phone opens on the day view unless the address names one. */
  /** Set once the override was written to the address; keeps it across a resize. */
  let viewWritten = $state(false);
  const viewOverride = $derived(
    (compact || viewWritten) && !data.viewInUrl && pageView === 'calendar',
  );
  const view = $derived<CalendarView>(viewOverride ? 'day' : data.view);
  const viewNow = $derived<CalendarPageView>(viewOverride ? 'day' : data.pageView);
  // Mirror the override in the address ONCE with a shallow replace (no load). The router may not
  // be started on the first hydration tick, so a failed write is ignored: the URL then just
  // carries no `view`, which is cosmetic.
  $effect(() => {
    if (!viewOverride || viewWritten) return;
    const id = setTimeout(() => {
      try {
        // The live address: a shallow replace (the `?booking=` removal) leaves `page.url` stale.
        const params = new URLSearchParams(location.search);
        params.set('view', 'day');
        replaceState(`?${params}`, page.state);
        viewWritten = true;
      } catch {
        // TODO(handoff): if the router is not started yet the address keeps no `view=day`
        // (the page still shows Día). Retry after `afterNavigate`. Ledger:
        // proposals/2026-11-21-hub-calendar-phones-followups.md.
      }
    }, 0);
    return () => clearTimeout(id);
  });
  const showAddButton = $derived(compactCalendar && data.eventTypes.length > 0 && canSchedule);

  // "…" menu rows. Register: same data and 16 h staleness as `ShiftBanner`.
  const dialogs = getShiftDialogs();
  let now = $state(Date.now());
  $effect(() => {
    if (!compactCalendar) return;
    const id = setInterval(() => (now = Date.now()), 60_000);
    return () => clearInterval(id);
  });
  const autoShift = $derived(
    (page.data.posSettings as { shiftMode?: string } | undefined)?.shiftMode === 'auto',
  );
  const shift = $derived(
    shiftEntry(page.data.openShift as Parameters<typeof shiftEntry>[0], now, autoShift),
  );
  const shiftLabel = $derived(
    shift.open
      ? m.pos_shift_income({ amount: formatMoney(shift.income) })
      : autoShift
        ? m.pos_shift_auto_waiting()
        : m.pos_no_open_shift(),
  );
  // Auto mode never offers "open": the first sale opens the shift (spec 148).
  const canShift = $derived(!!dialogs && canAct('pos', 'edit') && (shift.open || !autoShift));
  // Same list and link resolution as `PosNav` (module registry, access-filtered).
  const gotoItems = $derived(
    getAreaItems('pos', {
      schedulingEnabled: page.data.schedulingEnabled,
      navConfig: navConfig(),
      posPendingWork: posPendingWork(),
    }).filter((i) => canViewPath(i.href)),
  );
  const showUnscheduled = $derived(data.pending.length > 0 && canSchedule);
  let unscheduledOpen = $state(false);
  /** The native "PERSONAL" dropdown was removed (owner: duplicate of this
   *  filter's own "Personal" column) — its job (narrowing the grid's resource
   *  columns/subcolumns + persisting per-viewer) now runs off this filter's
   *  value. Only the plain any-of shape has a columns equivalent; exclude/
   *  empty ops leave the columns unnarrowed (the dropdown never supported
   *  them either). */
  $effect(() => {
    const f = bookingFilter.filters.staff;
    const next = f && f.kind === 'enum' && (f.op ?? 'is') === 'is' ? [...f.values] : [];
    // ONE-DIRECTIONAL: the filter is the source of truth, the preference only
    // mirrors it. `untrack` keeps the comparison out of this effect's
    // dependencies, and the equality check keeps an unrelated filter change
    // from rewriting `prefs.staff` with an equal-but-new array (which
    // recomputes the resource columns and every view's rows for nothing).
    const current = untrack(() => prefs.staff);
    if (current.length !== next.length || current.some((id, i) => id !== next[i]))
      prefs.setStaff(next);
  });

  // ── Unscheduled paid services tray (drag onto the grid, or pick a time) ──
  type PendingLine = PageData['pending'][number];
  type PendingDragPayload = {
    /** One entry when an item card is dragged, the customer's whole pending
     *  list when the group header is — the drop books them in this order. */
    lines: PendingLine[];
    mutationScope: string;
    timeZone: string;
  };
  const mutationScope = $derived(`pos:${page.data.activeOrgId ?? 'unknown'}`);
  const TRAY_KEY = 'hub-pos-unscheduled-tray';
  let trayOpen = $state(true);
  $effect(() => {
    try {
      trayOpen = localStorage.getItem(TRAY_KEY) !== 'closed';
    } catch {
      /* per-viewer convenience only */
    }
  });
  function toggleTray() {
    trayOpen = !trayOpen;
    try {
      localStorage.setItem(TRAY_KEY, trayOpen ? 'open' : 'closed');
    } catch {
      /* ignore */
    }
  }
  function startDrag(e: DragEvent, lines: PendingLine[]) {
    e.dataTransfer?.setData(
      CALENDAR_DROP_MIME,
      JSON.stringify({ lines, mutationScope, timeZone: data.orgTz } satisfies PendingDragPayload),
    );
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
  }
  /** Fall back to the create tray, carrying the ticket line (so the book still
   *  stamps its `booking_id`) PLUS the customer and — when exactly one active
   *  event type sells the line's product — the resolved service, so the tray
   *  opens on the slot grid instead of re-asking for facts already settled by
   *  the sale (owner bug 2026-10-10: it was opening completely empty). */
  function pickTime(
    p: PendingLine,
    day = currentDay,
    time?: string,
    resourceId?: string | null,
    eventTypeId: string | null = null,
  ) {
    createTarget = {
      day,
      time,
      resourceId,
      ticketId: p.ticketId,
      lineId: p.lineId,
      partyId: p.partyId,
      customerName: p.customerName,
      eventTypeId,
    };
  }
  /** Tray cards grouped by customer so many pending procedures for one client
   *  collapse to one expandable card instead of flooding the scroller. */
  const pendingGroups = $derived(groupPendingLines(data.pending));
  const hasPendingGroup = $derived(pendingGroups.some((g) => g.lines.length > 1));
  /** Group keys the viewer has expanded — session-only, collapsed by default. */
  let expandedGroups = $state<Set<string>>(new Set());
  function toggleGroup(key: string) {
    const next = new Set(expandedGroups);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    expandedGroups = next;
  }
  /** Book a pending line straight into a slot when its product maps to
   *  exactly ONE active service; otherwise (ambiguous, or the slot turns out
   *  taken) fall through to the prefilled tray. Shared by the tray's drag and
   *  click-to-pick gestures — the only thing that differs between them is how
   *  `day`/`time`/`resourceId` were decided.
   *
   *  `silent` is the group loop (`scheduleGroup`): it owns the summary toast
   *  and the single refresh, and must not have the tray open on top of the
   *  bookings it already made.
   *  @returns whether the line got booked.
   *
   *  TODO(handoff): spec 133 G1 — the tray books a NEW appointment for a sold
   *  line; it never offers the client's existing uncharged one ("Usar la cita"
   *  lives only in the sell flow's ScheduleStep). The server marks supplies
   *  that left at the sale either way. Proposal:
   *  minion-meta proposals/2026-12-06-pos-existing-appointment-followups.md §G1. */
  async function scheduleLine(
    p: PendingLine,
    day: string,
    time: string,
    resourceId: string | null,
    silent = false,
  ): Promise<boolean> {
    const matches = matchEventTypes(p, data.eventTypes);
    if (matches.length !== 1) {
      if (!silent) pickTime(p, day, time, resourceId, null);
      return false;
    }
    const [hour, minute] = time.split(':').map(Number);
    const start = resolveCalendarInstant(day, hour * 60 + minute, data.orgTz);
    if (!start.ok) {
      toastError(start.kind === 'nonexistent' ? m.cal_time_nonexistent() : m.cal_time_invalid());
      return false;
    }
    const scope = { mutationScope, timeZone: data.orgTz };
    const post = (confirmedClosureIds?: string[], force?: string) =>
      fetch(`/api/pos/tickets/${p.ticketId}/schedule`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          lineId: p.lineId,
          eventTypeId: matches[0].id,
          start: start.instant.toISOString(),
          resourceId,
          attendeeName: p.customerName,
          partyId: p.partyId,
          crmContactId: p.crmContactId,
          confirmedClosureIds,
          forceResourceId: force,
          overrideConflicts: force ? true : undefined,
        }),
      });
    // A ticket drop can use the existing walk-in fallback when the resource is
    // unambiguous. Carry the closure answer across that fallback as well.
    const force =
      resourceId ?? (matches[0].resourceIds.length === 1 ? matches[0].resourceIds[0] : null);
    let overrode = false;
    const res = await withClosureConfirmation(
      async (confirmedClosureIds) => {
        const normal = await post(confirmedClosureIds);
        if (!force || normal.status !== 409) return normal;
        const refusal = (await refusalBody(normal.clone())) as { code?: string } | null;
        if (refusal?.code !== 'slot_unavailable') return normal;
        const forced = await post(confirmedClosureIds, force);
        overrode = forced.ok;
        return forced;
      },
      (closures) => closureDialog.ask(closures),
      () => scope.mutationScope === mutationScope && scope.timeZone === data.orgTz,
    );
    if (!res) return false;
    if (res.status === 409) {
      toastError(m.pos_appt_drop_conflict());
      if (!silent) pickTime(p, day, time, resourceId, matches[0].id);
      return false;
    }
    if (!res.ok) {
      toastError(m.sched_move_failed(), refusalMessage(res.status, await refusalBody(res)));
      return false;
    }
    if (!silent) {
      toastSuccess(overrode ? m.pos_appt_scheduled_override() : m.pos_appt_scheduled());
      await refresh();
    }
    return true;
  }
  /** Drop a whole customer group (owner 2026-10-12: "drag the whole group into
   *  the calendar instead of only item by item"): every pending service from
   *  the dropped slot onwards, back-to-back, each as long as its own service,
   *  on the column's own staff. Sequential on purpose — the ticket schedule
   *  endpoint validates one slot at a time — and stopping at the first refusal
   *  keeps the bookings already made instead of half-rolling them back. */
  async function scheduleGroup(
    lines: PendingLine[],
    day: string,
    time: string,
    resourceId: string | null,
  ) {
    const [hour, minute] = time.split(':').map(Number);
    const slots = sequentialSlots(
      hour * 60 + minute,
      // An ambiguous line (no service, or more than one, sells its product)
      // stops the loop at its own index, so its 0 never times a booking.
      lines.map((p) => matchEventTypes(p, data.eventTypes)[0]?.length ?? 0),
    );
    let booked = 0;
    for (const [i, p] of lines.entries()) {
      if (i >= slots.length) {
        toastError(m.pos_appt_group_overflow({ name: p.description }));
        break;
      }
      if (!(await scheduleLine(p, day, slots[i], resourceId, true))) {
        toastError(m.pos_appt_group_stopped({ name: p.description }));
        break;
      }
      booked += 1;
    }
    if (booked > 0) {
      toastSuccess(m.pos_appt_group_scheduled({ count: String(booked) }));
      await refresh();
    }
  }
  /** Drag onto the calendar: the gesture settles day/time/resourceId, the
   *  scope guard is drag-specific (the payload was serialized at `dragstart`,
   *  which can race an org/timezone switch), then the rest is shared. */
  async function dropLine(payload: string, day: string, time: string, resourceId: string | null) {
    const drag = JSON.parse(payload) as PendingDragPayload;
    if (drag.mutationScope !== mutationScope || drag.timeZone !== data.orgTz) {
      toastError(m.cal_gesture_scope_changed());
      return;
    }
    if (drag.lines.length === 1) await scheduleLine(drag.lines[0], day, time, resourceId);
    else await scheduleGroup(drag.lines, day, time, resourceId);
  }
  /** Click-to-pick (owner 2026-10-10: "click opens a date/time picker"): the
   *  create tray IS the app's date/time picker (availability-aware slot
   *  picker), now prefilled with the line's customer and service, so a click
   *  opens it rather than a second, availability-blind picker. */
  function clickPick(p: PendingLine) {
    const matches = matchEventTypes(p, data.eventTypes);
    pickTime(p, currentDay, undefined, null, matches.length === 1 ? matches[0].id : null);
  }
  /** A tap in the phone sheet also closes it, so the create tray is not stacked under it. */
  function activate(p: PendingLine, inSheet: boolean) {
    if (inSheet) unscheduledOpen = false;
    clickPick(p);
  }
  function onCardKeydown(e: KeyboardEvent, p: PendingLine, inSheet = false) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate(p, inSheet);
    }
  }

  /** Everything a calendar drag can commit — `booking-mover.ts` (kit); see its
   *  doc comment for the plain/mergeWith/detach/group routing and why a 409
   *  isn't toasted here (the conflicts go back to the calendar's own dialog). */
  const mover = createBookingMover({
    apiBase: '/api/pos/appointments',
    onError: (detail) => toastError(m.sched_move_failed(), detail),
    refresh,
  });

  const accrualBySource = $derived(new Map(cal.accrualSummaries.map((s) => [s.sourceId, s])));

  // ── Complete → confirm consumption. `ConsumptionConfirmDialog` owns the
  //    accrual/defaults reads, the editable rows and the POST; this page only
  //    remembers which booking is open and the per-booking stock warning.
  let completeFor = $state<{ id: string; productId: string | null } | null>(null);
  let stockWarnings = $state<Record<string, string>>({}); // bookingId → message

  /** The clicked booking's visit siblings, if any (a status chip on a visit
   *  completes the whole visit). Closed siblings are left alone: the visit is
   *  completed all or none, and the server refuses a closed one. */
  function completeMembers(bookingId: string) {
    const b = cal.bookings.find((x) => x.id === bookingId);
    const group = b?.groupId ? cal.bookings.filter((x) => x.groupId === b.groupId) : b ? [b] : [];
    return group
      .filter(
        (mb) =>
          !isInactiveMemberStatus(mb.status) || (mb.id === bookingId && mb.status === 'no_show'),
      )
      .map((mb) => ({
        bookingId: mb.id,
        productId: mb.productId ?? null,
        title: data.eventTypes.find((e) => e.id === mb.eventTypeId)?.title ?? '',
      }));
  }

  /** Status chip / board drop: "completed" always asks what was consumed first
   *  (spec 033); every other status writes straight through. The server
   *  refuses a bare `completed` for a booking with stock to confirm (S4). */
  function openComplete(id: string) {
    completeFor = { id, productId: cal.bookings.find((x) => x.id === id)?.productId ?? null };
  }

  async function afterComplete(id: string, result: CompleteResult) {
    if (result.stockWarning)
      stockWarnings = { ...stockWarnings, [id]: result.stockWarning.message };
    else {
      const next = { ...stockWarnings };
      delete next[id];
      stockWarnings = next;
    }
    await refresh();
  }

  // ── Booking → charge handoff (Fresha-style checkout) ── writes the completed
  // booking to a consume-once key and lands on /pos/sell with the cart
  // pre-filled (service line rides pos_ticket_lines.bookingId).
  function chargeBooking(event: PayableEvent, planId: string | null = null) {
    dispatchSellChargeHandoff({
      storage: () => localStorage,
      identity: {
        actorId: page.data.user.id,
        orgId: page.data.activeOrgId ?? '',
      },
      input: {
        // One line per service the tray offered (a visit member carries no
        // product of its own, so the event type's catalog product prices it
        // — the same lookup the single-booking charge always did), plus one
        // per unpaid product line (spec 2026-10-10-hub-catalog-service-
        // unification §Slice 4) — `kind`/`qty` default to service/1 when
        // omitted, which is exactly what a service line is.
        lines: [
          ...event.lines.map((l) => {
            const et = data.eventTypes.find((e) => e.id === l.eventTypeId);
            return {
              bookingId: l.bookingId,
              productId: l.productId ?? et?.productId ?? null,
              title: l.title || (et?.title ?? ''),
            };
          }),
          ...(event.products ?? []).map((p) => ({
            bookingId: p.bookingId,
            productId: p.productId,
            title: p.title,
            kind: 'product' as const,
            qty: p.qty,
          })),
        ],
        partyId: event.partyId,
        customerName: event.booking.attendeeName ?? null,
        phone: event.booking.attendeePhone ?? null,
        // An instalment plan already covers the treatment → the till charges
        // the next instalment, not the full price again.
        planId,
      },
      navigate: () => void goto('/pos/sell'),
      onStorageFailure: () => toastError(m.pos_booking_handoff_storage_failed()),
    });
  }

  /** The calendar's own per-box Charge: one booking, its one service. */
  function chargeOne(b: Booking) {
    chargeBooking({
      booking: b,
      partyId: b.partyId ?? null,
      lines: [
        { bookingId: b.id, productId: b.productId ?? null, eventTypeId: b.eventTypeId, title: '' },
      ],
    });
  }

  // ── Event context menu (owner ask 2026-10-10: "calendar should have a context
  //    menu / right click interactions") ─────────────────────────────────────
  // The page owns it, because what an event can be done to is route knowledge:
  // the till handoff, the group endpoint and the unschedule verb all live here.
  // `calendar-context-menu.ts` decides WHICH entries apply (pure, tested); this
  // only labels them and runs them.
  /** The open menu: a calendar box, or a tray line (its only entry is
   *  cancel-paid). Entries derive from the window payload — no fetch on open
   *  (spec 2026-10-13 I1). */
  let ctxAt = $state<
    ({ box: BookingBox; tray?: never } | { tray: PendingLine; box?: never }) & {
      x: number;
      y: number;
    }
  >();
  /** Pending confirmation, by verb — the house ConfirmDialog owns the busy
   *  state and the failure line. `cancel-paid` voids every ticket, then (for a
   *  scheduled visit, `id` set) cancels the visit; a tray line has no visit. */
  let ctxConfirm = $state<
    | { kind: 'delete'; id: string }
    | {
        kind: 'cancel-paid';
        id: string | null;
        tickets: { id: string; humanId: string | null }[];
        services: string[];
      }
  >();
  /** The refund radio — cash is the owner's default (spec I3). */
  let refund = $state<RefundChoice>('cash');
  /** The void's own refusal, shown on the dialog's failure line instead of the
   *  generic "could not void" (a 403 names the role; `no_open_shift` the till). */
  let voidFailure = $state<string>();
  /** Voiding is `pos:manage` (what the route requires) — the entry is not offered below it. */
  const canVoid = $derived(canAct('pos', 'manage'));

  function openEventMenu(box: BookingBox, at: { x: number; y: number }) {
    ctxAt = { box, x: at.x, y: at.y };
  }

  function openTrayMenu(tray: PendingLine, e: MouseEvent) {
    if (!canVoid) return;
    e.preventDefault();
    ctxAt = { tray, x: e.clientX, y: e.clientY };
  }

  const ctxEntries: CalendarMenuEntry[] = $derived(
    !ctxAt
      ? []
      : ctxAt.tray
        ? [{ id: 'cancel-paid', kind: 'cancel-paid', danger: true }]
        : calendarMenuEntries({
            box: ctxAt.box,
            canPay: canAct('pos', 'edit'),
            canEdit: canSchedule,
            canVoid,
          }),
  );

  const CTX_ICON: Record<CalendarMenuEntry['kind'], ContextMenuItem['icon']> = {
    detail: Eye,
    charge: Receipt,
    sale: ReceiptText,
    split: Scissors,
    splitAll: Scissors,
    splitOne: Split,
    delete: Trash2,
    'cancel-paid': Ban,
  };
  function ctxLabel(e: CalendarMenuEntry): string {
    switch (e.kind) {
      case 'detail':
        return m.pos_appt_ctx_detail();
      case 'charge':
        return m.pos_appt_ctx_charge();
      case 'sale':
        return m.pos_appt_ctx_sale();
      case 'split':
        return m.pos_appt_ctx_split();
      case 'splitAll':
        return m.pos_appt_ctx_split_all();
      case 'splitOne':
        return m.pos_appt_ctx_split_one({ service: serviceTitle(e.bookingId) });
      case 'delete':
        return m.pos_appt_ctx_delete();
      case 'cancel-paid':
        return m.pos_appt_ctx_cancel_paid();
    }
  }

  /** A member's service title off the page's event types (the payload carries
   *  only the id). */
  function serviceTitle(bookingId: string | undefined): string {
    const b = data.bookings.find((x) => x.id === bookingId);
    return data.eventTypes.find((e) => e.id === b?.eventTypeId)?.title ?? '';
  }

  /** The calendar instance — it owns the colour sources and field lists, so the
   *  "Event display" branch of the event menu is built there (owner 2026-10-13:
   *  those controls moved off the toolbar kebab onto the event's own menu). */
  let calRef = $state<BookingCalendar | null>(null);

  const ctxItems: ContextMenuItem[] = $derived.by(() => {
    const own = ctxEntries.map((e) => ({
      id: e.id,
      label: ctxLabel(e),
      icon: CTX_ICON[e.kind],
      disabled: e.disabled,
      danger: e.danger,
      children: e.children?.map((c) => ({ id: c.id, label: ctxLabel(c), icon: CTX_ICON[c.kind] })),
    }));
    // Only an EVENT configures event appearance — the unscheduled tray's menu
    // is about one paid line, not about the grid.
    const display = ctxAt?.box ? calRef?.displayMenu() : null;
    return display ? [...own, display] : own;
  });

  /** Separate members out of the container, one `{detach:true}` POST each —
   *  the group endpoint takes the MEMBER's own id (a 2-member visit's detach
   *  destroys the container, which is the right end state for "split all").
   *  Sequential: each detach restores that member's own duration, and the
   *  server re-checks the window every time. */
  async function splitMembers(ids: string[]) {
    const scope = { mutationScope, timeZone: data.orgTz };
    const isCurrent = () => scope.mutationScope === mutationScope && scope.timeZone === data.orgTz;
    const confirmedClosures = new Set<string>();
    for (const id of ids) {
      const res = await withClosureConfirmation(
        (confirmedClosureIds) =>
          fetch(`/api/pos/appointments/${id}/group`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ detach: true, overrideConflicts: true, confirmedClosureIds }),
          }),
        (closures) => closureDialog.ask(closures),
        isCurrent,
        confirmedClosures,
      );
      if (!isCurrent()) return;
      if (!res) break;
      if (!res.ok) {
        toastError(
          m.pos_appt_ctx_split_failed(),
          refusalMessage(res.status, await refusalBody(res)),
        );
        break;
      }
    }
    await refresh();
  }

  /** Charge reads the drawer's detail ON PICK (not on open): the till handoff
   *  needs the event's rows, products and plan, which the window payload
   *  does not carry. */
  async function chargeEvent(anchorId: string) {
    try {
      const res = await fetch(`/api/pos/appointments/${anchorId}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = (await res.json()) as EventMenuDetail;
      chargeBooking(
        payableEventFrom({
          booking: d.booking,
          contactPartyId: d.contact?.partyId ?? null,
          anchorId,
          rows: eventServiceRows(d),
          products: d.products,
        }),
        d.plan?.plan.id ?? null,
      );
    } catch (e) {
      toastError(m.pos_appt_ctx_load_failed(), e instanceof Error ? e.message : undefined);
    }
  }

  /** Whole-ticket void with the chosen refund (spec 2026-10-13 I3/I6), one
   *  POST per ticket; a refusal (409: reconciled, no open shift…) toasts the
   *  server's reason and stops — the dialog stays open on the failure line. */
  async function voidTickets(tickets: { id: string }[], choice: RefundChoice) {
    for (const t of tickets) {
      const res = await fetch(`/api/pos/tickets/${t.id}/void`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refund: choice }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
          code?: string;
        };
        const key = voidRefusalKey(res.status, j);
        const reason =
          key === 'forbidden'
            ? m.pos_appt_cancel_paid_forbidden()
            : key === 'no_open_shift'
              ? m.pos_appt_cancel_paid_no_shift()
              : (j.error ?? j.message ?? `HTTP ${res.status}`);
        voidFailure = reason;
        toastError(m.pos_appt_cancel_paid_failed(), reason);
        throw new Error(reason);
      }
    }
  }

  async function cancelPaid(c: Extract<NonNullable<typeof ctxConfirm>, { kind: 'cancel-paid' }>) {
    voidFailure = undefined;
    await voidTickets(c.tickets, refund);
    if (c.id) await mover.setVisitStatus(c.id, 'cancelled', 'deleted');
    else await refresh();
  }

  function runCtxEntry(item: ContextMenuItem) {
    // The display branch is the calendar's; a field toggle keeps the menu open
    // so several can be flipped in one pass.
    const display = calRef?.pickDisplay(item.id);
    if (display) {
      if (display === 'closed') ctxAt = undefined;
      return;
    }
    const flat = ctxEntries.flatMap((e) => [e, ...(e.children ?? [])]);
    const entry = flat.find((e) => e.id === item.id);
    const at = ctxAt;
    ctxAt = undefined;
    if (!entry || !at) return;
    if (at.tray) {
      if (entry.kind === 'cancel-paid') {
        refund = 'cash';
        ctxConfirm = {
          kind: 'cancel-paid',
          id: null,
          tickets: [{ id: at.tray.ticketId, humanId: at.tray.ticketHumanId }],
          services: [at.tray.description],
        };
      }
      return;
    }
    const box = at.box;
    const anchorId = box.lead.id;
    switch (entry.kind) {
      case 'detail':
        detailId = anchorId;
        return;
      case 'charge':
        void chargeEvent(anchorId);
        return;
      case 'sale': {
        const [ticket] = cancelPaidTickets(box.members);
        if (ticket) void goto(`/pos/tickets/${ticket.id}`);
        return;
      }
      case 'splitAll':
        // The lead keeps the container; every other member leaves it.
        void splitMembers(box.members.slice(1).map((mb) => mb.id));
        return;
      case 'splitOne':
        if (entry.bookingId) void splitMembers([entry.bookingId]);
        return;
      case 'delete':
        ctxConfirm = { kind: 'delete', id: anchorId };
        return;
      case 'cancel-paid':
        refund = 'cash';
        // TODO(handoff): the dialog names the VISIT's service titles, not every
        // line of the ticket (spec 2026-10-13 I6 wording) — a ticket's other
        // lines need a lines-by-ticket read the window payload does not carry.
        // Ledger: proposals/2026-10-13-hub-calendar-context-menu-followups.md
        ctxConfirm = {
          kind: 'cancel-paid',
          id: anchorId,
          tickets: cancelPaidTickets(box.members),
          services: box.members.map((mb) => serviceTitle(mb.id)).filter(Boolean),
        };
        return;
    }
  }

  rememberView(
    'pos',
    () => ({
      filters: bookingFilter.filters,
      advanced: bookingFilter.advanced,
      detailId,
      tagFilter,
      trayOpen,
      expandedGroups,
    }),
    (saved) => {
      detailId = saved.detailId;
      bookingFilter.filters = saved.filters;
      bookingFilter.advanced = saved.advanced;
      tagFilter = saved.tagFilter;
      trayOpen = saved.trayOpen;
      expandedGroups = saved.expandedGroups;
    },
  );
</script>

<ClosureConfirmationDialog bind:this={closureDialog} timeZone={data.orgTz} />

<svelte:head><title>{m.pos_nav_appointments()} · {m.nav_pos()}</title></svelte:head>

<!-- The unscheduled tray's cards, shared by the desktop tray and the phone sheet.
     In the sheet nothing is draggable and there is no right-click menu: a tap picks. -->
{#snippet trayItem(p: PendingLine, inSheet: boolean)}
  <div
    class="tray-item"
    role="listitem"
    draggable={inSheet ? undefined : 'true'}
    ondragstart={inSheet ? undefined : (e) => startDrag(e, [p])}
    oncontextmenu={inSheet ? undefined : (e) => openTrayMenu(p, e)}
  >
    <!-- The whole card is the click target (owner 2026-10-10: "2
       interactions: click opens a date/time picker; dragging...").
       `role=button` lives on this inner row, not the outer
       `role=listitem` draggable wrapper, so the two semantics don't
       collide. -->
    <div
      class="tray-item-hit"
      role="button"
      tabindex="0"
      aria-haspopup="dialog"
      onclick={() => activate(p, inSheet)}
      onkeydown={(e) => onCardKeydown(e, p, inSheet)}
    >
      {#if !inSheet}<GripVertical size={iconSizes.sm} class="tray-grip" />{/if}
      <span class="tray-text">
        <span class="tray-title truncate">{p.description}</span>
        <span class="t-caption truncate">
          {p.customerName ?? '—'}
          {#if p.ticketHumanId}· #{p.ticketHumanId}{/if}
          · {formatDate(p.submittedAt, {
            day: 'numeric',
            month: 'short',
            timeZone: data.orgTz,
          })}
        </span>
      </span>
    </div>
  </div>
{/snippet}

{#snippet trayGroups(inSheet: boolean)}
  {#each pendingGroups as g (g.key)}
    {#if g.lines.length === 1}
      {@render trayItem(g.lines[0], inSheet)}
    {:else}
      <div class="tray-group" role="listitem">
        <!-- The header drags too: ONE gesture books every pending
             service of this customer back-to-back. The grip is the
             drag affordance and sits OUTSIDE the toggle, so it can't
             be mistaken for the expand control. -->
        <div
          class="tray-group-head"
          role="group"
          draggable={inSheet ? undefined : 'true'}
          ondragstart={inSheet ? undefined : (e) => startDrag(e, g.lines)}
        >
          {#if !inSheet}<GripVertical size={iconSizes.sm} class="tray-grip" />{/if}
          <Button
            variant="ghost"
            size="sm"
            class="tray-group-toggle"
            aria-expanded={expandedGroups.has(g.key)}
            onclick={() => toggleGroup(g.key)}
          >
            {#if expandedGroups.has(g.key)}<ChevronDown size={iconSizes.sm} />{:else}<ChevronRight
                size={iconSizes.sm}
              />{/if}
            <span class="tray-group-name truncate">{g.customerName ?? '—'}</span>
            <Badge size="sm">{m.pos_appt_group_count({ count: String(g.lines.length) })}</Badge>
          </Button>
        </div>
        {#if expandedGroups.has(g.key)}
          {#each g.lines as p (p.lineId)}
            {@render trayItem(p, inSheet)}
          {/each}
        {/if}
      </div>
    {/if}
  {/each}
{/snippet}

<!-- TODO(handoff): these rows, the shift dialog opened from them and the unscheduled sheet have
     no automated browser test (the mobile fixture mounts the scheduling page only); checked by
     hand at 390×844. Ledger: proposals/2026-11-21-hub-calendar-phones-followups.md. -->
<!-- Phone "…" menu rows (spec 145). Rows reuse the calendar's `.cc-row` button look. -->
{#snippet kebabRows()}
  {#if compactCalendar}
    {#if canShift}
      <Button
        variant="ghost"
        size="sm"
        class="cc-row"
        onclick={() => (shift.open ? dialogs?.startClose() : dialogs?.startOpen())}
      >
        <span class="k-label">{shift.open ? m.pos_shift_close_cta() : m.pos_shift_open_cta()}</span>
        {#if shift.attention}<span class="k-dot" aria-hidden="true"></span>{/if}
        {#if shift.stale}<span class="sr-only">{m.pos_shift_stale()}</span>{/if}
        <span class="k-value">{shiftLabel}</span>
        <ChevronRight size={iconSizes.sm} />
      </Button>
    {:else}
      <div class="k-row">
        <span class="k-label">{shiftLabel}</span>
        {#if shift.attention}<span class="k-dot" aria-hidden="true"></span>{/if}
        {#if shift.stale}<span class="sr-only">{m.pos_shift_stale()}</span>{/if}
      </div>
    {/if}
    {#if showUnscheduled}
      <Button
        variant="ghost"
        size="sm"
        class="cc-row"
        aria-haspopup="dialog"
        onclick={() => (unscheduledOpen = true)}
      >
        <span class="k-label">{m.pos_appt_unscheduled({ count: String(data.pending.length) })}</span
        >
        <ChevronRight size={iconSizes.sm} />
      </Button>
    {/if}
    {#if gotoItems.length}
      <p class="t-caption k-head">{m.pos_appt_goto()}</p>
      {#each gotoItems as i (i.id)}
        <a class="k-link" href={i.href}>{i.label}</a>
      {/each}
    {/if}
  {/if}
  {#if canClose}
    <Button
      variant="ghost"
      size="sm"
      class="cc-row"
      aria-haspopup="dialog"
      onclick={() => (createTarget = { day: currentDay, mode: 'close' })}
    >
      <span class="k-label">{m.cal_closure_menu()}</span>
      <ChevronRight size={iconSizes.sm} />
    </Button>
  {/if}
{/snippet}

<PageShell
  archetype="collection"
  scroll="region"
  labelledBy="pos-appointments-title"
  class={compactCalendar
    ? 'pos-appointments-surface is-compact-calendar'
    : 'pos-appointments-surface'}
>
  {#if !compactCalendar}
    <PageHeader
      documentTitle={false}
      titleId="pos-appointments-title"
      title={m.pos_nav_appointments()}
    >
      {#snippet leading()}
        <CalendarDays size={iconSizes.md} class="text-link shrink-0" />
      {/snippet}
      {#snippet primaryActions()}
        <!-- "New checkup" folded into this single button (owner: both accomplished
           the same task) — checkup is now a same-page choice on the new-appointment
           form, shown once the picked customer has paid treatment history. -->
        <Button
          size="sm"
          onclick={() => (createTarget = { day: currentDay })}
          disabled={data.eventTypes.length === 0 || !canSchedule}
          title={canSchedule ? undefined : m.no_permission()}
        >
          <Plus size={iconSizes.sm} />
          {m.pos_appt_new()}
        </Button>
      {/snippet}
    </PageHeader>

    {#if showUnscheduled}
      <section
        class="tray"
        aria-label={m.pos_appt_unscheduled({ count: String(data.pending.length) })}
      >
        <div class="tray-head">
          <Button
            variant="ghost"
            size="sm"
            class="tray-toggle"
            aria-expanded={trayOpen}
            onclick={toggleTray}
          >
            {#if trayOpen}<ChevronDown size={iconSizes.sm} />{:else}<ChevronRight
                size={iconSizes.sm}
              />{/if}
            {m.pos_appt_unscheduled({ count: String(data.pending.length) })}
          </Button>
          {#if trayOpen}<span class="t-caption">{m.pos_appt_unscheduled_hint()}</span>{/if}
          {#if trayOpen && hasPendingGroup}<span class="t-caption"
              >{m.pos_appt_group_drag_hint()}</span
            >{/if}
        </div>
        {#if trayOpen}
          <div class="tray-items" role="list">
            {@render trayGroups(false)}
          </div>
        {/if}
      </section>
    {/if}
  {/if}

  <DataView
    views={['calendar', 'table', 'board']}
    value={pageView}
    onchange={(v) =>
      navigate({
        view: v === 'calendar' ? (compact ? 'day' : view) : v === 'board' ? 'board' : 'table',
      })}
  >
    {#snippet children({ switcher, view: dv })}
      {#if dv === 'table' || dv === 'board'}
        <div class="dv-bar view-toolbar">
          {@render switcher()}
          {#if dv === 'board'}
            <FilterToolbar
              columns={bookingFilter.metas}
              bind:filters={bookingFilter.filters}
              bind:advanced={bookingFilter.advanced}
            />
          {/if}
          <TagFilter
            scope="event"
            tags={filterTagOptions}
            selected={tagFilter}
            onselect={(next) => (tagFilter = next)}
            ontagschange={() => refresh()}
          />
        </div>
        {#if dv === 'table'}
          <!-- The TABLE keeps the unfiltered rows: it holds the same `filters`
               and runs the identical pipeline itself, and pre-filtering would
               shrink its own chip option lists to the surviving rows. -->
          <BookingTable
            bookings={visibleBookings}
            bind:filters={bookingFilter.filters}
            bind:advanced={bookingFilter.advanced}
            resources={visibleResources}
            eventTypes={data.eventTypes}
            timeZone={data.orgTz}
            lifecycleToday={lifecycleDay.day}
            {customValues}
            scopeKey="pos:scheduling.bookings"
            onopen={(id) => (detailId = id)}
            canEdit={canSchedule}
            onstatus={canSchedule
              ? (id, s) => (s === 'completed' ? openComplete(id) : mover.setStatus(id, s))
              : undefined}
            onvisitstatus={canSchedule
              ? (id, s) => (s === 'completed' ? openComplete(id) : mover.setVisitStatus(id, s))
              : undefined}
            onstaff={canSchedule ? mover.moveBooking : undefined}
          />
        {:else}
          <BookingBoard
            bookings={shownBookings}
            resources={visibleResources}
            eventTypes={data.eventTypes}
            timeZone={data.orgTz}
            lifecycleToday={lifecycleDay.day}
            {customValues}
            axis={prefs.boardBy}
            onaxis={prefs.setBoardBy}
            onopen={(id) => (detailId = id)}
            onstatus={canSchedule
              ? (id, s) => (s === 'completed' ? openComplete(id) : mover.setStatus(id, s))
              : undefined}
            onvisitstatus={canSchedule
              ? (id, s) => (s === 'completed' ? openComplete(id) : mover.setVisitStatus(id, s))
              : undefined}
            onstaff={canSchedule ? mover.moveBooking : undefined}
          />
        {/if}
      {:else}
        <BookingCalendar
          bind:this={calRef}
          {view}
          compact={compactCalendar}
          kebabBadge={compactCalendar && showUnscheduled ? data.pending.length : null}
          kebabAttention={compactCalendar && shift.attention}
          style={showAddButton ? FAB_ROOM : undefined}
          features={{ agenda: compactCalendar, tapSummary: true }}
          date={currentDay}
          timeZone={data.orgTz}
          bookingLifecycle={data.bookingLifecycle}
          {mutationScope}
          bookings={shownBookings}
          resources={visibleResources}
          eventTypes={data.eventTypes}
          kinds={data.kinds}
          tagOptions={cal.tagOptions}
          categories={data.categories}
          blockColorBy={prefs.blockColorBy}
          sliverColorBy={prefs.sliverColorBy}
          oncolorby={prefs.setColorBy}
          onview={(view, date) => navigate({ view, date })}
          ondate={(date, opts) => (opts?.silent ? replaceDate(date) : navigate({ date }))}
          onrange={onRange}
          anchor={calAnchor}
          onanchor={(a) => (calAnchor = a)}
          busy={winCache.busy}
          windows={winCache.windows}
          onwindowretry={winCache.retry}
          weekDays={compactCalendar ? 3 : prefs.weekDays}
          onweekdays={prefs.setWeekDays}
          pxPerHour={prefs.pxPerHour}
          onpxperhour={prefs.setPxPerHour}
          subBy={compactCalendar ? 'none' : prefs.subBy}
          onsubby={prefs.setSubBy}
          {customValues}
          onopen={(id, opts) => {
            detailId = id;
            detailReschedule = !!opts?.reschedule;
          }}
          oncontextmenu={openEventMenu}
          onslot={newAt}
          closures={cal.closures}
          onreopen={canClose ? (c, o) => reopenClosure(c, o.group, refresh) : undefined}
          hours={data.hours}
          onmove={canSchedule ? mover.moveBooking : undefined}
          ondropexternal={canSchedule ? dropLine : undefined}
          invoices={cal.invoices}
          split={prefs.split}
          onsplit={prefs.setSplit}
        >
          {#snippet toolbarStart()}{@render switcher()}{/snippet}
          {#snippet tools()}
            <CollapsibleFilters activeCount={activeFilterCount} {compact}>
              <FilterToolbar
                columns={bookingFilter.metas}
                bind:filters={bookingFilter.filters}
                bind:advanced={bookingFilter.advanced}
              />
              <TagFilter
                scope="event"
                tags={filterTagOptions}
                selected={tagFilter}
                onselect={(next) => (tagFilter = next)}
                ontagschange={() => refresh()}
              />
            </CollapsibleFilters>
          {/snippet}
          {#snippet kebabItems()}{@render kebabRows()}{/snippet}
          <!-- POS-only extras. The grid, hover card, views and navigation are shared. -->
          {#snippet chips(b)}
            {@const acc = accrualBySource.get(b.id)}
            {#if acc}
              {#if acc.open > 0}
                <Badge variant="semantic" value="warning" size="sm"
                  >{m.sched_stock_committed({ value: formatMoney(acc.estValue) })}</Badge
                >
              {:else if acc.realized > 0}
                <a
                  href={acc.realizedEntryId ? `/stock/entries/${acc.realizedEntryId}` : '/stock'}
                  class="no-underline"
                >
                  <Badge variant="semantic" value="success" size="sm"
                    >{m.sched_stock_realized({ value: formatMoney(acc.realizedValue) })}</Badge
                  >
                </a>
              {:else}
                <Badge size="sm">{m.sched_stock_released()}</Badge>
              {/if}
            {/if}
            {#if stockWarnings[b.id]}
              <span class="t-caption warn">
                {stockWarnings[b.id]}
                <Button
                  variant="ghost"
                  size="sm"
                  onclick={() => (completeFor = { id: b.id, productId: b.productId ?? null })}
                  >{m.sched_stock_retry_post()}</Button
                >
              </span>
            {/if}
          {/snippet}

          <!-- PATCH/complete live under /api/scheduling → gated centrally by
         scheduling:edit, not pos:edit — gate on that capability here too. -->
          {#snippet actions(b, o)}
            <!-- Same gate as the context menu: a booking a ticket already charged is not
                 offered for charging again (FACES report 2026-11-03). -->
            {#if b.status === 'completed' && !b.paid && canAct('pos', 'edit')}
              <Button
                variant="outline"
                size={o?.touch ? 'md' : 'sm'}
                onclick={() => chargeOne(b as Booking)}
              >
                <ShoppingCart size={iconSizes.sm} />
                {m.pos_appt_charge()}
              </Button>
            {/if}
            <!-- Touch: labelled buttons only. Cancel and no-show stay in the
                 appointment drawer, behind their confirmations. -->
            {#if o?.touch}
              {#if isLiveBookingStatus(b.status)}
                <Button
                  variant="outline"
                  size="md"
                  disabled={!canSchedule}
                  onclick={() => (completeFor = { id: b.id, productId: b.productId ?? null })}
                >
                  <Check size={iconSizes.sm} />
                  {m.sched_mark_complete()}
                </Button>
              {/if}
            {:else if isLiveBookingStatus(b.status)}
              <span
                class="hc-act"
                data-tip={canSchedule ? m.sched_mark_complete() : m.no_permission()}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={m.sched_mark_complete()}
                  disabled={!canSchedule}
                  onclick={() => (completeFor = { id: b.id, productId: b.productId ?? null })}
                >
                  <Check size={iconSizes.sm} />
                </Button>
              </span>
              <span
                class="hc-act"
                data-tip={canSchedule ? m.sched_mark_noShow() : m.no_permission()}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={m.sched_mark_noShow()}
                  disabled={!canSchedule || mover.pending(b.id)}
                  loading={mover.pending(b.id)}
                  onclick={() => mover.setStatus(b.id, 'no_show')}
                >
                  <UserX size={iconSizes.sm} />
                </Button>
              </span>
              <span
                class="hc-act"
                data-tip={canSchedule ? m.sched_cancel_booking() : m.no_permission()}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={m.sched_cancel_booking()}
                  disabled={!canSchedule || mover.pending(b.id)}
                  loading={mover.pending(b.id)}
                  onclick={() => mover.setStatus(b.id, 'cancelled')}
                >
                  <X size={iconSizes.sm} />
                </Button>
              </span>
            {/if}
          {/snippet}
        </BookingCalendar>
      {/if}
    {/snippet}
  </DataView>
</PageShell>

{#if showAddButton}
  <CalendarAddButton
    label={m.pos_appt_new()}
    onclick={() => (createTarget = { day: currentDay })}
  />
{/if}

<Sheet
  bind:open={unscheduledOpen}
  title={m.pos_appt_unscheduled({ count: String(data.pending.length) })}
  placement="bottom"
>
  <div class="tray-items in-sheet" role="list">
    {@render trayGroups(true)}
  </div>
</Sheet>

<!-- Mounted only with ≥ 1 entry: a menu with nothing to offer must not paint
     an empty box (spec 2026-10-13 I2). -->
{#if ctxAt && ctxItems.length}
  <ContextMenu
    x={ctxAt.x}
    y={ctxAt.y}
    items={ctxItems}
    label={m.pos_appt_ctx_label()}
    onselect={runCtxEntry}
    onclose={() => (ctxAt = undefined)}
  />
{/if}

{#if ctxConfirm?.kind === 'delete'}
  {@const id = ctxConfirm.id}
  <ConfirmDialog
    open
    tone="danger"
    title={m.pos_appt_ctx_delete_title()}
    message={m.pos_appt_ctx_delete_message()}
    confirmLabel={m.pos_appt_ctx_delete_confirm()}
    failureMessage={m.pos_appt_ctx_delete_failed()}
    onconfirm={() => mover.setVisitStatus(id, 'cancelled', 'deleted')}
    onconfirmed={() => (ctxConfirm = undefined)}
    onclose={() => (ctxConfirm = undefined)}
  />
{:else if ctxConfirm?.kind === 'cancel-paid'}
  {@const c = ctxConfirm}
  <ConfirmDialog
    open
    tone="danger"
    title={m.pos_appt_cancel_paid_title()}
    message={c.id ? m.pos_appt_cancel_paid_message() : m.pos_appt_cancel_paid_tray_message()}
    confirmLabel={m.pos_appt_cancel_paid_confirm()}
    failureMessage={voidFailure ?? m.pos_appt_cancel_paid_failed()}
    onconfirm={() => cancelPaid(c)}
    onconfirmed={() => (ctxConfirm = undefined)}
    onclose={() => (ctxConfirm = undefined)}
  >
    {#snippet details()}
      <dl class="void-facts">
        <dt>{m.pos_appt_cancel_paid_tickets()}</dt>
        <dd>{c.tickets.map((t) => (t.humanId ? `#${t.humanId}` : t.id.slice(0, 8))).join(', ')}</dd>
        {#if c.services.length}
          <dt>{m.pos_appt_cancel_paid_services()}</dt>
          <dd>{c.services.join(', ')}</dd>
        {/if}
      </dl>
      <VoidRefundChoice bind:value={refund} />
    {/snippet}
  </ConfirmDialog>
{/if}

<BookingDetailDrawer
  bookingId={detailId}
  startInReschedule={detailReschedule}
  apiBase="/api/pos/appointments"
  canEdit={canSchedule}
  canUndoComplete={canAct('pos', 'delete')}
  onclose={() => {
    detailId = null;
    detailReschedule = false;
  }}
  onchanged={() => refresh()}
  onnavigate={(id) => {
    detailId = id;
    detailReschedule = false;
  }}
  resources={data.resources}
  timeZone={data.orgTz}
  lifecycleToday={lifecycleDay.day}
  {mutationScope}
  {customValues}
  onpay={canAct('pos', 'edit') ? chargeBooking : undefined}
/>

<BookingCreateDrawer
  target={createTarget}
  eventTypes={data.eventTypes}
  resources={data.resources}
  timeZone={data.orgTz}
  {mutationScope}
  closures={cal.closures}
  {canClose}
  onclose={() => (createTarget = null)}
  onbooked={onCreated}
  onclosed={refresh}
/>

<ConsumptionConfirmDialog
  bookingId={completeFor?.id ?? null}
  productId={completeFor?.productId ?? null}
  members={completeFor ? completeMembers(completeFor.id) : undefined}
  apiBase="/api/pos/appointments"
  onclose={() => (completeFor = null)}
  oncompleted={(result) => afterComplete(completeFor?.id ?? '', result)}
/>

<style>
  /* .dv-bar's shape comes from the shared `.view-toolbar` contract (app.css). */
  .tray {
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-4);
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-1);
  }
  .tray-head {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    flex-wrap: wrap;
  }
  .tray-head :global(.tray-toggle) {
    padding-inline: var(--space-1);
  }
  .tray-items {
    display: flex;
    gap: var(--space-2);
    overflow-x: auto;
    padding-bottom: var(--space-1);
    scrollbar-width: thin;
  }
  .tray-item {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    width: 16rem;
    padding: var(--space-1) var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    background: var(--color-surface-2);
    cursor: grab;
  }
  .tray-item:active {
    cursor: grabbing;
  }
  .tray-item-hit {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    border-radius: var(--radius-sm);
    outline: none;
  }
  .tray-item-hit:focus-visible {
    box-shadow: var(--shadow-focus);
  }
  .tray-group-head {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    cursor: grab;
  }
  .tray-group-head:active {
    cursor: grabbing;
  }
  .tray-item :global(.tray-grip),
  .tray-group-head :global(.tray-grip) {
    color: var(--color-text-tertiary);
    flex-shrink: 0;
  }
  .tray-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .tray-title {
    font-size: var(--font-size-body);
    color: var(--color-text-primary);
  }
  .tray-group {
    flex-shrink: 0;
    width: 16rem;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .tray-group :global(.tray-group-toggle) {
    width: 100%;
    justify-content: flex-start;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    background: var(--color-surface-2);
    padding-inline: var(--space-2);
  }
  .tray-group :global(.tray-group-toggle > span) {
    width: 100%;
  }
  .tray-group-name {
    flex: 1;
    min-width: 0;
    text-align: left;
    color: var(--color-text-primary);
  }
  /* The toggle now shares its row with the drag grip, so it takes the
     remaining track instead of the whole width. */
  .tray-group-head :global(.tray-group-toggle) {
    flex: 1;
    min-width: 0;
  }
  /* Phone sheet: the same cards, stacked and full width. */
  .tray-items.in-sheet {
    flex-direction: column;
    overflow-x: visible;
    padding-bottom: calc(var(--space-1) + env(safe-area-inset-bottom, 0px));
  }
  .in-sheet .tray-item,
  .in-sheet .tray-group {
    width: 100%;
  }
  .in-sheet .tray-item {
    cursor: pointer;
  }
  .in-sheet .tray-item-hit {
    min-height: var(--control-height-touch);
  }
  /* "…" menu rows (the calendar's `.cc-row` styles the buttons; these are the extras). */
  .k-label {
    flex: 1;
    text-align: left;
    color: var(--color-text-primary);
  }
  .k-value {
    font-size: var(--font-size-caption);
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .k-row,
  .k-link {
    font-size: var(--font-size-label);
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--control-height-touch);
    padding: 0 var(--space-2);
    color: var(--color-text-primary);
    text-decoration: none;
  }
  .k-head {
    margin: var(--space-2) var(--space-2) 0;
    color: var(--color-text-secondary);
  }
  .k-dot {
    flex-shrink: 0;
    width: var(--space-2);
    height: var(--space-2);
    border-radius: var(--radius-full);
    background: var(--color-warning-fg);
  }
  .warn {
    color: var(--color-danger-fg);
  }
  /* Cancel-paid dialog: the facts (tickets, services) and the refund choice. */
  .void-facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--space-1) var(--space-3);
    margin: 0;
  }
  .void-facts dt {
    color: var(--color-text-tertiary);
  }
  .void-facts dd {
    margin: 0;
    color: var(--color-text-primary);
  }
</style>
