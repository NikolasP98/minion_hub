<script lang="ts">
  import { rememberView } from '$lib/shell/remember-view.svelte';
  /**
   * The team calendar — the SAME `BookingCalendar` grid and page kit
   * `/pos/appointments` runs on (spec 2026-09-27 S3). It replaced the
   * `@event-calendar/core` renderer plus its `CalendarStore`, `CalendarToolbar`,
   * `EventHoverCard` and `MoveConfirmDialog`, so this surface gains the runway,
   * colour sources, configurable hover/block fields, drag-move + resize,
   * merge-on-drop, the create tray and the detail drawer, and keeps what was
   * only ever here: the agenda view, the staff/kind filters and the per-viewer
   * "show linked tags" preference.
   *
   * Everything scheduling-specific reaches the grid through props, snippets and
   * callbacks — nothing about this route lives inside the component.
   */
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import { CalendarDays, Check, Plus, UserX, X } from 'lucide-svelte';
  import { onDestroy, untrack } from 'svelte';
  import { invalidate, goto, replaceState } from '$lib/navigation';
  import { page } from '$app/state';
  import { phone } from '$lib/state/ui/phone.svelte';
  import CalendarAddButton from '$lib/components/scheduling/CalendarAddButton.svelte';
  import {
    Button,
    EmptyState,
    MultiSelectFilter,
    PageHeader,
    Select,
    Toggle,
    iconSizes,
  } from '$lib/components/ui';
  import { PageShell } from '$lib/components/ui/foundations';
  import * as m from '$lib/paraglide/messages';
  import BookingCalendar, {
    type CalendarAnchor,
  } from '$lib/components/scheduling/BookingCalendar.svelte';
  import DataView from '$lib/components/data-view/DataView.svelte';
  import BookingTable from '$lib/components/scheduling/BookingTable.svelte';
  import BookingBoard from '$lib/components/scheduling/BookingBoard.svelte';
  import { isLiveBookingStatus } from '$lib/components/scheduling/booking-lifecycle';
  import { createBookingCustomValues } from '$lib/components/scheduling/kit/booking-custom-values.svelte';
  import BookingDetailDrawer from '$lib/components/scheduling/BookingDetailDrawer.svelte';
  import BookingCreateDrawer, {
    type BookingCreateTarget,
  } from '$lib/components/scheduling/BookingCreateDrawer.svelte';
  import type { CreatedBooking } from '$lib/components/scheduling/AppointmentForm.svelte';
  import TagFilter from '$lib/components/tags/TagFilter.svelte';
  import FilterToolbar from '$lib/components/data-table/FilterToolbar.svelte';
  import CollapsibleFilters from '$lib/components/data-table/CollapsibleFilters.svelte';
  import { isFilterActive } from '$lib/components/data-table/filters';
  import { createBookingFilter } from '$lib/components/scheduling/kit/booking-filter.svelte';
  import { createBookingLifecycleDay } from '$lib/components/scheduling/kit/booking-lifecycle-day.svelte';
  import {
    calendarCacheRange,
    calendarLoadDays,
    calendarWindowScope,
    type CalendarBooking,
    type CalendarPageView,
    type CalendarView,
  } from '$lib/components/scheduling/calendar-window';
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
  import { fetchJson } from '$lib/api/fetch-json';
  import { toastError } from '$lib/state/ui/toast.svelte';
  import { isInactiveMemberStatus } from '$lib/components/scheduling/booking-groups';
  import ConsumptionConfirmDialog from '$lib/components/scheduling/ConsumptionConfirmDialog.svelte';
  import type { CompleteResult } from '$lib/components/scheduling/consumption-lines';
  import { instantDateKey } from '$lib/time/zoned';

  /** Bottom room so the last row clears the "+" (56) and the assistant launcher (48 + 3 gaps). */
  const FAB_ROOM = '--cal-fab-room:calc(56px + 48px + 3 * 12px + env(safe-area-inset-bottom, 0px))';

  type PageData = Granted<LoadedPageData['scheduling']>;
  let { data }: { data: PageData } = $props();

  async function refresh(): Promise<void> {
    await invalidate('scheduling:data');
  }

  // ── Week cache for the calendar's infinite scrolling ──────────────────────
  // Identical wiring to `/pos/appointments` (`window-cache.svelte.ts`), over the
  // narrower scheduling payload: no tickets, no accrual chips.
  type WindowPayload = Pick<PageData, 'bookings' | 'tagOptions' | 'closures'>;
  const winCache = createCalendarWindowCache<WindowPayload>({
    fetchWindow: async (from, to, signal) => {
      const res = await fetch(`/api/scheduling/calendar?from=${from}&to=${to}`, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { calendarScope, ...payload } = (await res.json()) as WindowPayload & {
        calendarScope: string | null;
      };
      return { calendarScope, payload };
    },
    merge: (parts) => {
      const bookings: WindowPayload['bookings'] = [];
      const tags = new Map<string, WindowPayload['tagOptions'][number]>();
      const closures = new Map<string, WindowPayload['closures'][number]>();
      for (const week of parts) {
        bookings.push(...week.bookings);
        for (const t of week.tagOptions) if (!tags.has(t.id)) tags.set(t.id, t);
        for (const c of week.closures) closures.set(c.id, c);
      }
      return { bookings, tagOptions: [...tags.values()], closures: [...closures.values()] };
    },
  });
  onDestroy(winCache.dispose);
  /** What the calendar renders: the union of the loaded weeks. */
  const cal = $derived(winCache.data);

  /** The calendar's last reported visible range — what "near the screen" means
   *  for the tag filter. */
  let visibleFirst = $state('');
  let visibleLast = $state('');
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
      // `tagOptions` is window-wide and merge deduplicates it across buckets.
      if (!week)
        out.set(key, (week = { bookings: [], tagOptions: current.tagOptions, closures: [] }));
      return week;
    };
    for (const booking of current.bookings)
      bucket(instantDateKey(new Date(booking.start), current.orgTz)).bookings.push(booking);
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
      if (mutationRefresh && current.view !== 'day') winCache.refetchVisible();
    });
  });

  // ── Per-viewer "show linked tags" (server-side preference, this surface only)
  // Off ⇒ boxes and the filter show a booking's OWN event tags, never the ones
  // inherited from its client or its service.
  // svelte-ignore state_referenced_locally
  let showInheritedTags = $state(data.showInheritedTags);
  // Mirror the prop on every later load (the toggle writes the server preference,
  // so a reload must not fight the optimistic local value it already matches).
  $effect(() => {
    showInheritedTags = data.showInheritedTags;
  });
  async function setShowInheritedTags(next: boolean) {
    const previous = showInheritedTags;
    showInheritedTags = next; // optimistic — visual feedback before the round trip
    try {
      await fetchJson('/api/me/preferences/calendar', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: { showInheritedTags: next } }),
      });
    } catch {
      showInheritedTags = previous;
      toastError(m.sched_cal_show_linked_tags_error());
    }
  }

  /** Per-viewer calendar prefs — `hub-scheduling-calendar-*` localStorage keys
   *  (the POS surface keeps its own `hub-pos-calendar-*` namespace). */
  const prefs = createCalendarPrefs('scheduling');

  // ── Staff + kind filters (client-side over the loaded window) ─────────────
  // Staff is the persisted per-viewer selection SHARED with /pos/appointments
  // (`prefs.staff`), pruned to staff that still exist. A `?staff=` deep link
  // overrides it until the first toggle, which writes the result through —
  // following a link must not silently replace someone's saved selection.
  // Kind is seeded from `?kind=`, then local: a toggle must not re-run the load
  // for data the page already holds.
  // svelte-ignore state_referenced_locally
  let staffOverride = $state<Set<string> | null>(data.staff.length ? new Set(data.staff) : null);
  const staff = $derived(staffOverride ?? knownStaff(prefs.staff, data.resources));
  function setStaff(next: Set<string>) {
    staffOverride = null;
    prefs.setStaff([...next]);
  }
  // svelte-ignore state_referenced_locally
  let kindId = $state(data.kindId);
  const staffOptions = $derived(
    data.resources.map((r) => ({ value: r.id, label: r.name, color: r.color ?? undefined })),
  );
  const kindOptions = $derived([
    { value: '', label: m.sched_cal_all_kinds() },
    ...data.kinds.map((k) => ({ value: k.id, label: k.name })),
  ]);
  /** Day view draws one column per resource, so a staff filter narrows the
   *  columns as well as the boxes. */
  const visibleResources = $derived(
    staff.size === 0 ? data.resources : data.resources.filter((r) => staff.has(r.id)),
  );

  // Tag filter (own, client and service tags) — session-local, empty = all.
  let tagFilter = $state<Set<string>>(new Set());

  /** One pass: drop inherited tags when the preference is off, then apply the
   *  staff / kind / tag filters. The grid only ever sees what it should draw. */
  const visibleBookings = $derived(
    cal.bookings
      .map((b): CalendarBooking =>
        showInheritedTags || !b.tags?.length
          ? b
          : { ...b, tags: b.tags.filter((t) => t.origin === 'own') },
      )
      .filter(
        (b) =>
          (staff.size === 0 || staff.has(b.resourceId)) &&
          (!kindId || b.kindId === kindId) &&
          (tagFilter.size === 0 || (b.tags ?? []).some((t) => tagFilter.has(t.id))),
      ),
  );

  const canEdit = $derived(canAct('scheduling', 'edit'));
  const canCreate = $derived(canAct('scheduling', 'create'));
  /** Spec 147: closing the agenda is booking work (central gate: scheduling:create OR pos:create). */
  const canClose = $derived(canCreate || canAct('pos', 'create'));
  /** The create tray's own gate — same capability the button uses. */
  const canBook = $derived(canCreate);
  let detailId = $state<string | null>(null);
  /** Set by the calendar's "Mover a…": the drawer opens on the time editor. */
  let detailReschedule = $state(false);

  // Deep link (spec 139): `?booking=<id>` opens that appointment once (kit reader).
  readBookingDeepLink({
    searchParams: () => page.url.searchParams,
    open: (id) => (detailId = id),
    replaceUrl: (params) => replaceState(`?${params}`, page.state),
  });

  /** The focused day per the URL, which the runway moves with a shallow replace —
   *  so it runs AHEAD of `data.day` (`settled-day.svelte.ts` owns the workaround). */
  const settled = createSettledDay({
    pageDay: () => data.day,
    view: () => view,
    replaceUrl: (params) => replaceState(`?${params}`, page.state),
  });
  const currentDay = $derived(settled.currentDay);
  const replaceDate = settled.replaceDate;
  /** Same organization-day rule as the grid. */
  const localDay = (iso: string) => instantDateKey(new Date(iso), data.orgTz);
  const mutationScope = $derived(`scheduling:${page.data.activeOrgId ?? 'unknown'}`);

  /** Tags the filter offers: the ones on bookings currently ON SCREEN plus the
   *  selected ones — and, with the preference off, own-scope tags only. */
  const filterTagOptions = $derived.by(() =>
    visibleTagOptions({
      options: showInheritedTags ? cal.tagOptions : cal.tagOptions.filter((t) => !t.origin),
      bookings: visibleBookings,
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

  /** Empty grid space → the create TRAY with the snapped slot prefilled.
   *  `/scheduling/bookings/new` stays a route for deep links; nothing in the
   *  grid navigates to it any more. */
  let createTarget = $state<BookingCreateTarget | null>(null);
  function newAt(day: string, time: string, resourceId: string | null) {
    createTarget = { day, time, resourceId };
  }
  async function onCreated(booking: CreatedBooking) {
    createTarget = null;
    const day = localDay(booking.startTime);
    await refresh();
    if (day !== currentDay) await navigate({ date: day });
  }

  /** One custom-column store for the grid, the table and the board. */
  const customValues = createBookingCustomValues();
  // ── ONE filter for calendar / table / board (same kit as pos/appointments) ──
  const lifecycleDay = createBookingLifecycleDay(
    () => data.bookingLifecycle === true,
    () => data.orgTz,
  );
  const bookingFilter = createBookingFilter({
    bookings: () => visibleBookings,
    resources: () => visibleResources,
    eventTypes: () => data.eventTypes,
    timeZone: () => data.orgTz,
    lifecycleToday: () => lifecycleDay.day,
    customValues,
  });
  const shownBookings = $derived(bookingFilter.shown);
  /** Phone layout (spec 145): seeded from the server's cookie hint so SSR and first paint
   *  agree, then follows the live media query. */
  // svelte-ignore state_referenced_locally
  let compact = $state(data.phoneHint ?? false);
  $effect(() => {
    compact = phone.current;
  });
  /** Live filters shown on the collapsed "Filters" trigger below 768px. */
  const activeFilterCount = $derived(
    Object.values(bookingFilter.filters).filter(isFilterActive).length +
      (bookingFilter.advanced ? 1 : 0) +
      (staff.size ? 1 : 0) +
      (kindId ? 1 : 0) +
      (tagFilter.size ? 1 : 0),
  );
  $effect(() => {
    void customValues.load();
  });
  const pageView = $derived(
    data.pageView === 'table' || data.pageView === 'board' ? data.pageView : 'calendar',
  );

  const compactCalendar = $derived(compact && pageView === 'calendar' && data.resources.length > 0);
  /** A phone opens on the day view unless the address names one. */
  /** Set once the override was written to the address; keeps it across a resize. */
  let viewWritten = $state(false);
  const viewOverride = $derived(
    (compact || viewWritten) && !data.viewInUrl && pageView === 'calendar',
  );
  const view = $derived<CalendarView>(viewOverride ? 'day' : data.view);
  const viewNow = $derived<CalendarPageView>(viewOverride ? 'day' : data.pageView);
  // Mirror the override in the address ONCE with a shallow replace (no load). The router may
  // not be started on the first hydration tick, so a failed write is ignored: the URL then just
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
  const showAddButton = $derived(compactCalendar && data.eventTypes.length > 0 && canCreate);

  /** Drag/resize/merge/detach commits — `booking-mover.ts`, on this surface's
   *  own API base (`/api/scheduling/bookings` + its `[id]/group` twin). */
  const mover = createBookingMover({
    apiBase: '/api/scheduling/bookings',
    onError: (detail) => toastError(m.sched_move_failed(), detail),
    refresh,
  });

  // ── Complete → confirm consumption (spec 033). Same wiring as
  //    `/pos/appointments`: every "completed" gesture opens the shared dialog
  //    instead of writing the status; other statuses write straight through.
  let completeFor = $state<{ id: string; productId: string | null } | null>(null);
  function openComplete(id: string) {
    const b = cal.bookings.find((x) => x.id === id);
    completeFor = { id, productId: b?.productId ?? null };
  }

  /** The clicked booking's visit, minus its closed siblings (all or none: one would refuse it). */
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

  async function afterComplete(result: CompleteResult) {
    if (result.stockWarning) toastError(result.stockWarning.message);
    await refresh();
  }

  rememberView(
    'scheduling',
    () => ({
      filters: bookingFilter.filters,
      advanced: bookingFilter.advanced,
      detailId,
      tagFilter,
      staffOverride,
      kindId,
    }),
    (saved) => {
      detailId = saved.detailId;
      bookingFilter.filters = saved.filters;
      bookingFilter.advanced = saved.advanced;
      tagFilter = saved.tagFilter;
      staffOverride = saved.staffOverride;
      kindId = saved.kindId;
    },
  );
</script>

<svelte:head><title>{m.sched_calendar_title()} · {m.nav_scheduling()}</title></svelte:head>

<PageShell
  archetype="collection"
  scroll="region"
  labelledBy="scheduling-calendar-title"
  class={compactCalendar
    ? 'scheduling-calendar-surface is-compact-calendar'
    : 'scheduling-calendar-surface'}
>
  {#if !compactCalendar}
    <PageHeader
      documentTitle={false}
      titleId="scheduling-calendar-title"
      title={m.sched_calendar_title()}
      subtitle={m.sched_calendar_subtitle()}
    >
      {#snippet leading()}
        <CalendarDays size={iconSizes.md} class="text-link shrink-0" />
      {/snippet}
      {#snippet primaryActions()}
        <Button
          size="sm"
          onclick={() => (createTarget = { day: currentDay })}
          disabled={data.eventTypes.length === 0 || !canCreate}
          title={canCreate ? undefined : m.no_permission()}
        >
          <Plus size={iconSizes.sm} />
          {m.appt_new_title()}
        </Button>
      {/snippet}
    </PageHeader>
  {/if}

  {#if data.resources.length === 0}
    <EmptyState title={m.sched_empty_resources()} />
  {:else}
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
          <div class="dv-bar view-toolbar" data-action-scope="collection">
            {@render switcher()}
            <CollapsibleFilters activeCount={activeFilterCount} {compact}>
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
            </CollapsibleFilters>
          </div>
          {#if dv === 'table'}
            <!-- The TABLE keeps the unfiltered rows: it holds the same `filters`
                 and runs the identical pipeline itself (pre-filtering would
                 shrink its own chip option lists to the surviving rows). -->
            <BookingTable
              bookings={visibleBookings}
              bind:filters={bookingFilter.filters}
              bind:advanced={bookingFilter.advanced}
              resources={visibleResources}
              eventTypes={data.eventTypes}
              timeZone={data.orgTz}
              lifecycleToday={lifecycleDay.day}
              {customValues}
              scopeKey="scheduling:scheduling.bookings"
              onopen={(id) => (detailId = id)}
              {canEdit}
              onstatus={canEdit
                ? (id, s) => (s === 'completed' ? openComplete(id) : mover.setStatus(id, s))
                : undefined}
              onvisitstatus={canEdit
                ? (id, s) => (s === 'completed' ? openComplete(id) : mover.setVisitStatus(id, s))
                : undefined}
              onstaff={canEdit ? mover.moveBooking : undefined}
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
              onstatus={canEdit
                ? (id, s) => (s === 'completed' ? openComplete(id) : mover.setStatus(id, s))
                : undefined}
              onvisitstatus={canEdit
                ? (id, s) => (s === 'completed' ? openComplete(id) : mover.setVisitStatus(id, s))
                : undefined}
              onstaff={canEdit ? mover.moveBooking : undefined}
            />
          {/if}
        {:else}
          <BookingCalendar
            {view}
            compact={compactCalendar}
            style={showAddButton ? FAB_ROOM : undefined}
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
            hours={data.hours}
            features={{ agenda: true, split: false, tapSummary: true }}
            blockColorBy={prefs.blockColorBy}
            sliverColorBy={prefs.sliverColorBy}
            oncolorby={prefs.setColorBy}
            weekDays={compactCalendar ? 3 : prefs.weekDays}
            onweekdays={prefs.setWeekDays}
            pxPerHour={prefs.pxPerHour}
            onpxperhour={prefs.setPxPerHour}
            subBy={compactCalendar ? 'none' : prefs.subBy}
            onsubby={prefs.setSubBy}
            {customValues}
            onview={(view, date) => navigate({ view, date })}
            ondate={(date, opts) => (opts?.silent ? replaceDate(date) : navigate({ date }))}
            onrange={onRange}
            anchor={calAnchor}
            onanchor={(a) => (calAnchor = a)}
            busy={winCache.busy}
            windows={winCache.windows}
            onwindowretry={winCache.retry}
            onopen={(id, opts) => {
              detailId = id;
              detailReschedule = !!opts?.reschedule;
            }}
            onslot={canCreate ? newAt : undefined}
            closures={cal.closures}
            onreopen={canClose ? (c, o) => reopenClosure(c, o.group, refresh) : undefined}
            onmove={canEdit ? mover.moveBooking : undefined}
          >
            {#snippet toolbarStart()}{@render switcher()}{/snippet}
            {#snippet kebabItems()}
              {#if canClose}
                <Button
                  variant="ghost"
                  size="sm"
                  class="cc-row"
                  aria-haspopup="dialog"
                  onclick={() => (createTarget = { day: currentDay, mode: 'close' })}
                >
                  {m.cal_closure_menu()}
                </Button>
              {/if}
            {/snippet}
            {#snippet tools()}
              <CollapsibleFilters activeCount={activeFilterCount} {compact}>
                <FilterToolbar
                  columns={bookingFilter.metas}
                  bind:filters={bookingFilter.filters}
                  bind:advanced={bookingFilter.advanced}
                />
                <MultiSelectFilter
                  class="cal-staff-filter"
                  label={m.sched_cal_staff()}
                  options={staffOptions}
                  selected={staff}
                  onToggle={(v) => {
                    const next = new Set(staff);
                    if (next.has(v)) next.delete(v);
                    else next.add(v);
                    setStaff(next);
                  }}
                  onClear={() => setStaff(new Set())}
                  allLabel={m.sched_cal_all_staff()}
                />
                <Select
                  aria-label={m.sched_kind_label()}
                  size="sm"
                  value={kindId ?? ''}
                  options={kindOptions}
                  onchange={(v) => (kindId = v ? String(v) : null)}
                />
                <TagFilter
                  scope="event"
                  tags={filterTagOptions}
                  selected={tagFilter}
                  onselect={(next) => (tagFilter = next)}
                  ontagschange={() => refresh()}
                />
                <Toggle
                  size="sm"
                  checked={showInheritedTags}
                  label={m.sched_cal_show_linked_tags()}
                  onchange={setShowInheritedTags}
                />
              </CollapsibleFilters>
            {/snippet}

            {#snippet actions(b, o)}
              <!-- Touch: labelled buttons only; cancel and no-show stay in the
                   appointment drawer, behind their confirmations. -->
              {#if o?.touch}
                {#if isLiveBookingStatus(b.status)}
                  <Button
                    variant="outline"
                    size="md"
                    disabled={!canEdit}
                    onclick={() => openComplete(b.id)}
                  >
                    <Check size={iconSizes.sm} />
                    {m.sched_mark_complete()}
                  </Button>
                {/if}
              {:else if isLiveBookingStatus(b.status)}
                <span
                  class="hc-act"
                  data-tip={canEdit ? m.sched_mark_complete() : m.no_permission()}
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={m.sched_mark_complete()}
                    disabled={!canEdit}
                    onclick={() => openComplete(b.id)}
                  >
                    <Check size={iconSizes.sm} />
                  </Button>
                </span>
                <span class="hc-act" data-tip={canEdit ? m.sched_mark_noShow() : m.no_permission()}>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={m.sched_mark_noShow()}
                    disabled={!canEdit}
                    onclick={() => mover.setStatus(b.id, 'no_show')}
                  >
                    <UserX size={iconSizes.sm} />
                  </Button>
                </span>
                <span
                  class="hc-act"
                  data-tip={canEdit ? m.sched_cancel_booking() : m.no_permission()}
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={m.sched_cancel_booking()}
                    disabled={!canEdit}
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
  {/if}
</PageShell>

{#if showAddButton}
  <CalendarAddButton
    label={m.appt_new_title()}
    onclick={() => (createTarget = { day: currentDay })}
  />
{/if}

<ConsumptionConfirmDialog
  bookingId={completeFor?.id ?? null}
  productId={completeFor?.productId ?? null}
  members={completeFor ? completeMembers(completeFor.id) : undefined}
  apiBase="/api/scheduling/bookings"
  onclose={() => (completeFor = null)}
  oncompleted={afterComplete}
/>

<BookingDetailDrawer
  bookingId={detailId}
  startInReschedule={detailReschedule}
  apiBase="/api/scheduling/bookings"
  {canEdit}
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
/>

<!-- The create tray books through THIS surface's own endpoint and capability
     (the panel defaults to the POS pair, which a scheduler may not hold). -->
<BookingCreateDrawer
  target={createTarget}
  eventTypes={data.eventTypes}
  resources={data.resources}
  timeZone={data.orgTz}
  {mutationScope}
  bookEndpoint="/api/scheduling/bookings"
  {canBook}
  closures={cal.closures}
  {canClose}
  onclose={() => (createTarget = null)}
  onbooked={onCreated}
  onclosed={refresh}
/>

<style>
  /* Shape comes from the shared `.view-toolbar` contract (app.css). */
</style>
