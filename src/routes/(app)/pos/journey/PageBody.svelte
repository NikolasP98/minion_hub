<script lang="ts">
  /**
   * TEST page: one appointment, start to finish, on one screen. Left: clients by next appointment.
   * Middle: the agenda, which turns into the selected appointment. Right: the steps still to do.
   * Every write goes through the hub's own endpoints and forms; this page only arranges them.
   */
  import { onDestroy, tick, untrack } from 'svelte';
  import { ArrowLeft, CalendarPlus, Plus, UsersRound, X } from 'lucide-svelte';
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import type { PosSettingsRead } from '$server/services/pos.service';
  import { page } from '$app/state';
  import { goto, invalidate } from '$lib/navigation';
  import { canAct, canViewPath } from '$lib/access/can.svelte';
  import {
    Badge,
    Banner,
    Button,
    Collapsible,
    EmptyState,
    MorphPanel,
    PageHeader,
    Select,
    SelectableList,
    iconSizes,
  } from '$lib/components/ui';
  import { PageShell } from '$lib/components/ui/foundations';
  import AppointmentForm, {
    type CreatedBooking,
  } from '$lib/components/scheduling/AppointmentForm.svelte';
  import BookingCalendar from '$lib/components/scheduling/BookingCalendar.svelte';
  import BookingDetailDrawer, {
    type BookingDetailPayload,
  } from '$lib/components/scheduling/BookingDetailDrawer.svelte';
  import {
    calendarLoadDays,
    calendarWindowScope,
  } from '$lib/components/scheduling/calendar-window';
  import AppointmentSummary from '$lib/components/scheduling/journey/AppointmentSummary.svelte';
  import JourneySteps from '$lib/components/scheduling/journey/JourneySteps.svelte';
  import JourneyThread from '$lib/components/scheduling/journey/JourneyThread.svelte';
  import {
    clientOfBooking,
    clientsOnDay,
    oneRowEach,
    withOpenVisit,
    type JourneyClient,
    type OpenVisit,
  } from '$lib/components/scheduling/journey/clients';
  import { dayInWords, whenInWords } from '$lib/components/scheduling/journey/when';
  import { createCalendarWindowCache } from '$lib/components/scheduling/kit/window-cache.svelte';
  import { mondayOf } from '$lib/components/scheduling/runway';
  import type { PayableEvent, VisitRow } from '$lib/components/scheduling/visit';
  import {
    appointmentChargeInput,
    dispatchSellChargeHandoff,
  } from '$lib/components/pos/sell-charge-handoff';
  import * as m from '$lib/paraglide/messages';
  import { phone } from '$lib/state/ui/phone.svelte';
  import { toastError, toastSuccess } from '$lib/state/ui/toast.svelte';
  import { overlappingClosures } from '$lib/time/closures';
  import { dateKeyAddDays, instantDateKey } from '$lib/time/zoned';
  import { formatTime } from '$lib/utils/format';

  type PageData = Granted<LoadedPageData['journey']>;
  let { data, posSettings }: { data: PageData; posSettings: PosSettingsRead } = $props();

  /** By value: a refresh hands over a new `data`, and the detail panel re-reads (dropping what the
   *  cashier had picked) whenever a prop of its load changes. */
  const orgTz = $derived(data.orgTz);
  const mutationScope = $derived(`pos:${page.data.activeOrgId ?? 'unknown'}`);
  const canBook = $derived(canAct('pos', 'create'));
  const canEdit = $derived(canAct('pos', 'edit') || canAct('pos', 'create'));

  async function refresh() {
    await Promise.all([invalidate('pos:journey'), invalidate('pos:pending')]);
  }

  // ── Agenda data: the same per-week cache and endpoint as the POS calendar ──
  type Window = Pick<PageData, 'bookings' | 'closures'>;
  const cache = createCalendarWindowCache<Window>({
    fetchWindow: async (from, to, signal) => {
      const res = await fetch(`/api/pos/appointments?from=${from}&to=${to}`, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as Window & { calendarScope: string | null };
      return {
        calendarScope: body.calendarScope,
        payload: { bookings: body.bookings, closures: body.closures },
      };
    },
    merge: (parts) => ({
      bookings: parts.flatMap((p) => p.bookings),
      closures: [
        ...new Map(parts.flatMap((p) => p.closures).map((c) => [c.id, c] as const)).values(),
      ],
    }),
  });
  onDestroy(cache.dispose);
  const cal = $derived(cache.data);
  const dayOf = (iso: string) => instantDateKey(new Date(iso), data.orgTz);

  function seed(current: PageData): Map<string, Window> {
    const weeks = new Map<string, Window>();
    const week = (day: string) => {
      const key = mondayOf(day);
      const found = weeks.get(key) ?? { bookings: [], closures: [] };
      weeks.set(key, found);
      return found;
    };
    for (const b of current.bookings) week(dayOf(b.start)).bookings.push(b);
    for (const c of current.closures) week(dayOf(c.start)).closures.push(c);
    return weeks;
  }
  let seeded = false;
  $effect(() => {
    const current = data;
    const scope = calendarWindowScope(page.data.activeOrgId, current.orgTz);
    untrack(() => {
      cache.reconcile({
        activeScope: scope,
        seedScope: current.calendarScope,
        seedRange: calendarLoadDays(current.day, 'week'),
        seed: seed(current),
      });
      // A refresh after a write also re-reads a week the first load did not cover.
      if (seeded) cache.refetchVisible();
      seeded = true;
    });
  });

  const compact = $derived(phone.current);
  // svelte-ignore state_referenced_locally
  let date = $state(data.day);
  // svelte-ignore state_referenced_locally
  let range = $state({ from: data.day, to: data.day });
  function onrange(first: string, last: string) {
    range = { from: first, to: last };
    // The day filter belongs to the week on screen; scrolled away, it would hide clients unseen.
    if (dayFilter && !selected && (dayFilter < first || dayFilter > last)) dayFilter = null;
    cache.setVisibleRange(first, last, { prefetch: true });
  }

  // ── Clients ──
  let more = $state<JourneyClient[]>([]);
  let loadedOffset = $state<number | null | undefined>(undefined);
  const nextOffset = $derived(loadedOffset === undefined ? data.nextOffset : loadedOffset);
  let loadingMore = $state(false);
  async function showMore() {
    if (nextOffset === null || loadingMore) return;
    loadingMore = true;
    try {
      const res = await fetch(`/api/pos/journey/clients?offset=${nextOffset}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { clients: JourneyClient[]; nextOffset: number | null };
      more = [...more, ...body.clients];
      loadedOffset = body.nextOffset;
    } catch {
      toastError(m.journey_more_failed());
    } finally {
      loadingMore = false;
    }
  }
  /** The appointment on screen, as the list showed it when it was opened. */
  let openVisit = $state.raw<OpenVisit | null>(null);
  const allClients = $derived(withOpenVisit(oneRowEach([...data.clients, ...more]), openVisit));
  function visitOf(id: string): OpenVisit | null {
    const listed = allClients.find((c) => c.visits.some((v) => v.id === id));
    const visit = listed?.visits.find((v) => v.id === id);
    if (listed && visit) return { client: listed, visit };
    const b = cal.bookings.find((x) => x.id === id);
    if (!b) return null;
    const partyId = b.partyId ?? null;
    const client = allClients.find((c) => partyId !== null && c.partyId === partyId);
    return {
      client: client ?? { key: partyId ?? id, name: b.attendeeName, partyId, contactId: null },
      visit: { id, start: b.start, service: serviceOf(b.eventTypeId) },
    };
  }
  const serviceOf = (id: string) => data.eventTypes.find((e) => e.id === id)?.title ?? '';
  let dayFilter = $state<string | null>(null);
  const clients = $derived(
    dayFilter ? clientsOnDay(cal.bookings, dayFilter, data.orgTz, serviceOf) : allClients,
  );

  // ── Selection: an appointment, or a client with nothing booked ──
  let bookingId = $state<string | null>(null);
  let unbooked = $state<JourneyClient | null>(null);
  const selected = $derived(bookingId !== null || unbooked !== null);
  /** What the panel shows; outlives the selection while the panel closes. */
  let shown = $state<{ bookingId: string | null; unbooked: JourneyClient | null }>({
    bookingId: null,
    unbooked: null,
  });
  let detail = $state<BookingDetailPayload | null>(null);
  /** "More details": also opens the rest of each service, under its line in the summary. */
  let moreOpen = $state(false);
  let rows = $state<VisitRow[]>([]);
  let drawer = $state<BookingDetailDrawer | null>(null);
  let calendar = $state<BookingCalendar | null>(null);
  /** A notice only: the form and the detail panel ask before they write into closed hours. */
  const closureAt = (start: string, end: string) =>
    overlappingClosures(cal.closures, Date.parse(start), Date.parse(end))[0];
  const closedNow = $derived(
    detail ? closureAt(detail.booking.startTime, detail.booking.endTime) : undefined,
  );

  const selectedBooking = $derived(
    bookingId
      ? {
          id: bookingId,
          partyId:
            cal.bookings.find((b) => b.id === bookingId)?.partyId ??
            detail?.contact?.partyId ??
            detail?.booking.partyId ??
            null,
        }
      : null,
  );
  const selectedKey = $derived(unbooked?.key ?? clientOfBooking(clients, selectedBooking)?.key);
  /** The selected client's upcoming visits, whatever day the list is filtered to. */
  const visits = $derived(clientOfBooking(allClients, selectedBooking)?.visits ?? []);

  async function openBooking(id: string, start?: string) {
    add = null;
    // Bring the event on screen first, so the panel grows out of it.
    const on = start ? dayOf(start) : null;
    if (on && (on < range.from || on > range.to)) await calendar?.goToDay(on);
    openVisit = visitOf(id);
    unbooked = null;
    bookingId = id;
    if (shown.bookingId !== id) moreOpen = false;
    shown = { bookingId: id, unbooked: null };
  }
  function openClient(client: JourneyClient) {
    const next = client.visits[0];
    if (next) return void openBooking(next.id, next.start);
    add = null;
    bookingId = null;
    openVisit = null;
    unbooked = client;
    shown = { bookingId: null, unbooked: client };
  }
  function back() {
    const key = selectedKey;
    bookingId = null;
    unbooked = null;
    openVisit = null;
    // The control that had focus is gone: hand it back to the client's row.
    void tick().then(() =>
      stage?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key ?? '')}"]`)?.focus(),
    );
  }
  function panelClosed() {
    moreOpen = false;
    shown = { bookingId: null, unbooked: null };
    detail = null;
    rows = [];
  }
  const origin = () =>
    shown.bookingId
      ? stage?.querySelector<HTMLElement>(`[data-booking-id="${CSS.escape(shown.bookingId)}"]`)
      : stage?.querySelector<HTMLElement>('[data-part="agenda"]');

  // ── Booking a new appointment: the form takes the list's place, the agenda offers the times ──
  type Add = {
    partyId: string | null;
    name: string | null;
    phone: string | null;
    contactId: string | null;
    eventTypeId: string | null;
  };
  let add = $state<Add | null>(null);
  let pick = $state<{ day: string; time: string } | null>(null);
  let freeSlots = $state<{ start: string; end: string }[]>([]);
  let pickedSlot = $state<{ start: string; end: string } | null>(null);
  /** Closed hours are never offered, but staff may still press one: say so, do not refuse. */
  const closedHere = $derived(pickedSlot ? closureAt(pickedSlot.start, pickedSlot.end) : undefined);
  function startAdd(prefill: Partial<Add> = {}) {
    bookingId = null;
    unbooked = null;
    openVisit = null;
    pick = null;
    add = {
      partyId: null,
      name: null,
      phone: null,
      contactId: null,
      eventTypeId: null,
      ...prefill,
    };
  }
  function stopAdd() {
    add = null;
    pick = null;
    freeSlots = [];
    pickedSlot = null;
  }
  async function booked(booking: CreatedBooking) {
    stopAdd();
    dayFilter = null;
    await refresh();
    toastSuccess(m.journey_booked());
    await openBooking(booking.id, booking.startTime);
  }
  /** The free times start today: nobody books into yesterday. */
  const slotRange = $derived({
    from: range.from < data.day ? data.day : range.from,
    to: range.to < data.day ? data.day : range.to,
  });

  function toTill(event: PayableEvent, planId: string | null) {
    dispatchSellChargeHandoff({
      storage: () => localStorage,
      identity: { actorId: page.data.user.id, orgId: page.data.activeOrgId ?? '' },
      input: appointmentChargeInput(event, planId, data.eventTypes),
      navigate: () => void goto('/pos/sell'),
      onStorageFailure: () => toastError(m.pos_booking_handoff_storage_failed()),
    });
  }

  let stage = $state<HTMLElement | null>(null);
  const LINKS = [
    ['[data-part="row"][aria-selected="true"]', '[data-part="panel"]'],
    ['[data-part="panel"]', '[data-part="step"][aria-current="step"] [data-part="dot"]'],
  ] as const;
  const steps = $derived(bookingId !== null && detail !== null);
</script>

<PageShell archetype="workspace" scroll="region">
  <PageHeader title={m.journey_nav()} subtitle={m.journey_subtitle()}>
    {#snippet secondaryActions()}
      <Badge variant="semantic" value="info">{m.journey_test_badge()}</Badge>
    {/snippet}
  </PageHeader>

  <div
    class="stage"
    class:has-steps={steps}
    class:has-selection={selected}
    class:is-adding={add !== null}
    bind:this={stage}
  >
    <section class="card clients" aria-labelledby="journey-clients">
      <header class="card-head">
        <h2 class="t-title" id="journey-clients">
          {add ? m.journey_add_title() : m.journey_clients()}
        </h2>
        {#if !add && canBook}
          <Button size="sm" onclick={() => startAdd()}>
            <Plus size={iconSizes.sm} aria-hidden="true" />{m.journey_add()}
          </Button>
        {/if}
      </header>
      {#if add}
        <div class="card-body">
          {#if closedHere}
            <Banner tone="danger" label={m.cal_closure_title()} class="t-body"
              >{m.cal_closure_warning({ reason: closedHere.reason })}</Banner
            >
          {/if}
          {#key add}
            <AppointmentForm
              eventTypes={data.eventTypes}
              resources={data.resources}
              timeZone={orgTz}
              {mutationScope}
              bookEndpoint="/api/pos/appointments"
              {canBook}
              initialPartyId={add.partyId}
              initialCustomerName={add.name}
              initialPhone={add.phone}
              initialEventTypeId={add.eventTypeId}
              lockCustomer={add.name !== null}
              bookPayload={add.contactId ? { crmContactId: add.contactId } : undefined}
              {slotRange}
              {pick}
              bind:freeSlots
              bind:pickedSlot
              onbooked={booked}
              oncancel={stopAdd}
            />
          {/key}
        </div>
      {:else}
        {#if dayFilter}
          <Button
            variant="outline"
            size="sm"
            class="day-chip"
            aria-label={`${dayInWords(dayFilter)}. ${m.journey_filter_clear()}`}
            onclick={() => (dayFilter = null)}
          >
            {dayInWords(dayFilter)}<X size={iconSizes.sm} aria-hidden="true" />
          </Button>
        {/if}
        <div class="card-body">
          <SelectableList
            label={m.journey_clients()}
            items={clients}
            getKey={(c) => c.key}
            selected={selectedKey ?? null}
            onselect={openClient}
          >
            {#snippet item(c)}
              <span class="name">{c.name ?? m.journey_unnamed()}</span>
              {#if c.visits[0]}
                <span class="when"
                  >{dayFilter
                    ? formatTime(c.visits[0].start, orgTz)
                    : whenInWords(c.visits[0].start, orgTz, data.day)}</span
                >
                <span class="t-caption">{c.visits[0].service}</span>
              {:else}
                <span class="t-caption">{m.journey_nothing_booked()}</span>
              {/if}
            {/snippet}
            {#snippet empty()}
              <EmptyState
                compact
                icon={UsersRound}
                title={dayFilter ? m.journey_no_day() : m.journey_no_clients()}
                description={dayFilter ? undefined : m.journey_no_clients_hint()}
              />
            {/snippet}
          </SelectableList>
          {#if !dayFilter && nextOffset !== null}
            <Button variant="ghost" size="sm" loading={loadingMore} onclick={showMore}
              >{m.journey_more()}</Button
            >
          {/if}
        </div>
      {/if}
    </section>

    <section class="card middle" aria-label={m.journey_calendar()}>
      <MorphPanel open={selected} {origin} onclosed={panelClosed}>
        {#snippet base()}
          <div class="agenda" data-part="agenda">
            <BookingCalendar
              bind:this={calendar}
              view="week"
              {compact}
              {date}
              timeZone={orgTz}
              {mutationScope}
              bookings={cal.bookings}
              closures={cal.closures}
              resources={data.resources}
              eventTypes={data.eventTypes}
              weekDays={compact ? 3 : 6}
              features={{
                merge: false,
                createDrag: false,
                createDblClick: false,
                createClick: add !== null,
                split: false,
                kebab: false,
                viewSwitcher: false,
                offHours: false,
              }}
              onview={() => {}}
              ondate={(d) => (date = d)}
              {onrange}
              busy={cache.busy}
              windows={cache.windows}
              onwindowretry={cache.retry}
              onopen={(id) => {
                if (!add) void openBooking(id);
              }}
              onday={(d) => (dayFilter = dayFilter === d ? null : d)}
              selectedDay={dayFilter}
              openSlots={add ? freeSlots : []}
              pickedSlot={add ? pickedSlot : null}
              onslot={add ? (day, time) => (pick = { day, time }) : undefined}
            >
              {#snippet block(b)}
                <span class="evt-line evt-name">{b.attendeeName ?? m.journey_unnamed()}</span>
                <span class="evt-line"
                  >{formatTime(b.start, orgTz)} · {serviceOf(b.eventTypeId)}</span
                >
              {/snippet}
            </BookingCalendar>
          </div>
        {/snippet}
        <div class="detail">
          <header class="card-head">
            <Button variant="ghost" size="sm" onclick={back}>
              <ArrowLeft size={iconSizes.sm} aria-hidden="true" />{m.journey_back()}
            </Button>
          </header>
          <div class="card-body">
            {#if shown.unbooked}
              {@const client = shown.unbooked}
              <EmptyState
                icon={CalendarPlus}
                title={m.journey_book_none({ name: client.name ?? m.journey_unnamed() })}
                description={m.journey_book_none_hint()}
              >
                {#snippet action()}
                  {#if canBook}
                    <Button
                      onclick={() =>
                        startAdd({
                          partyId: client.partyId,
                          contactId: client.contactId,
                          name: client.name,
                        })}>{m.journey_book()}</Button
                    >
                  {/if}
                {/snippet}
              </EmptyState>
            {:else}
              {#if visits.length > 1}
                <Select
                  size="sm"
                  label={m.journey_pick_visit()}
                  options={visits.map((v) => ({
                    value: v.id,
                    label: `${whenInWords(v.start, orgTz, data.day)} · ${v.service}`,
                  }))}
                  value={bookingId ?? ''}
                  onchange={(id) => {
                    const v = visits.find((x) => x.id === id);
                    if (v) void openBooking(v.id, v.start);
                  }}
                />
              {/if}
              <BookingDetailDrawer
                bind:this={drawer}
                bookingId={shown.bookingId}
                apiBase="/api/pos/appointments"
                {canEdit}
                canUndoComplete={canAct('pos', 'delete')}
                onclose={back}
                onchanged={refresh}
                onnavigate={(id) => void openBooking(id)}
                resources={data.resources}
                timeZone={orgTz}
                {mutationScope}
                omit={['payment', 'stock', 'complete', 'event']}
                ondetail={(d, r) => {
                  detail = d;
                  rows = r;
                }}
              >
                {#snippet frame({ body, footer, notices, serviceLine, productLine })}
                  {#if detail}
                    <AppointmentSummary
                      {detail}
                      {rows}
                      timeZone={orgTz}
                      today={data.day}
                      currency={data.eventTypes.find((e) => e.id === detail?.booking.eventTypeId)
                        ?.currency ?? 'PEN'}
                      closed={closedNow?.reason ?? null}
                      serviceLine={moreOpen ? serviceLine : undefined}
                      productLine={moreOpen ? productLine : undefined}
                    />
                    {@render notices()}
                    {#key detail.booking.id}
                      <Collapsible
                        label={m.journey_more_details()}
                        bind:open={moreOpen}
                        presentation="bare"
                        class="border-t border-[var(--color-border)] pt-2"
                        summaryClass="t-body cursor-pointer py-2"
                      >
                        <div class="more">
                          {@render body()}
                          {@render footer()}
                        </div>
                      </Collapsible>
                    {/key}
                  {:else}
                    {@render body()}
                  {/if}
                {/snippet}
              </BookingDetailDrawer>
            {/if}
          </div>
        </div>
      </MorphPanel>
    </section>

    <section class="steps" aria-label={m.journey_steps()} inert={!steps}>
      {#if detail && shown.bookingId}
        {@const d = detail}
        <div class="steps-inner">
          <JourneySteps
            detail={d}
            {rows}
            eventTypes={data.eventTypes}
            {posSettings}
            timeZone={orgTz}
            onstatus={async (status) => drawer?.patchStatus(status)}
            onchanged={async () => {
              await drawer?.reloadDetail();
              await invalidate('pos:shift');
            }}
            ontill={(event, planId) => {
              if (canViewPath('/pos/sell')) toTill(event, planId);
            }}
            onnext={() =>
              startAdd({
                partyId: d.booking.partyId ?? d.contact?.partyId ?? null,
                contactId: d.booking.crmContactId,
                name: d.booking.attendeeName ?? d.contact?.displayName ?? null,
                phone: d.booking.attendeePhone,
                eventTypeId: d.booking.eventTypeId,
              })}
          />
        </div>
      {/if}
    </section>

    {#if selected && !compact}
      <JourneyThread {stage} links={LINKS} key={`${selectedKey}:${bookingId}:${steps}`} />
    {/if}
  </div>
</PageShell>

<style>
  .stage {
    position: relative;
    display: grid;
    grid-template-columns: 18rem minmax(0, 1fr) 0rem;
    grid-template-rows: minmax(0, 1fr);
    flex: 1;
    min-height: 0;
    padding: var(--space-4);
    background: var(--color-surface-2);
    transition: grid-template-columns var(--duration-slow) var(--ease-standard);
  }
  .stage.has-steps {
    grid-template-columns: 17rem minmax(0, 1fr) 24rem;
  }
  .stage.is-adding {
    grid-template-columns: 21rem minmax(0, 1fr) 0rem;
  }
  .card {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    border: 1px solid var(--color-border-subtle);
    border-radius: var(--radius-xl);
    background: var(--color-surface-1);
  }
  .middle {
    display: grid;
    margin-left: var(--space-6);
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    min-height: var(--control-height-touch);
    padding: var(--space-3) var(--space-4) var(--space-2);
  }
  .card-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: var(--space-2) var(--space-2) var(--space-3);
  }
  .more {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    padding-top: var(--space-2);
  }
  .is-adding .clients .card-body,
  .detail .card-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    padding: var(--space-2) var(--space-4) var(--space-4);
  }
  .clients :global(.day-chip) {
    align-self: flex-start;
    margin: 0 var(--space-4) var(--space-1);
    border-color: var(--color-accent);
    border-radius: var(--radius-full);
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
    color: var(--color-link);
  }
  .name,
  .when {
    display: block;
    overflow-wrap: anywhere;
  }
  .name {
    font-weight: 600;
  }
  .evt-line {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--font-size-caption);
  }
  .evt-name {
    font-weight: 600;
  }
  .when {
    font-size: var(--font-size-body);
    color: var(--color-text-secondary);
  }
  .agenda,
  .detail {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100%;
  }
  .agenda {
    padding: var(--space-3);
  }
  .steps {
    min-width: 0;
    min-height: 0;
    overflow: hidden auto;
    opacity: 0;
    transition: opacity var(--duration-normal) var(--ease-standard);
  }
  .has-steps .steps {
    opacity: 1;
  }
  /* A fixed width, so the text does not re-wrap while the column opens. */
  .steps-inner {
    width: 24rem;
    padding-left: var(--space-6);
  }

  @media (max-width: 1180px) {
    .stage,
    .stage.has-steps,
    .stage.is-adding {
      grid-template-columns: 17rem minmax(0, 1fr);
      grid-template-rows: auto auto;
      align-content: start;
      gap: var(--space-4);
      overflow-y: auto;
    }
    .stage.is-adding {
      grid-template-columns: 22rem minmax(0, 1fr);
    }
    .clients {
      grid-row: 1 / span 2;
      max-height: 44rem;
    }
    .middle {
      height: 44rem;
      margin-left: 0;
    }
    .has-selection .middle {
      height: auto;
    }
    .steps {
      grid-column: 2;
      overflow: visible;
    }
    .steps-inner {
      width: 100%;
      padding-left: 0;
    }
  }
  /* A phone gets a sequence: list and agenda, then the appointment, then its steps. */
  @media (max-width: 767px) {
    .stage,
    .stage.has-steps,
    .stage.is-adding {
      display: flex;
      flex-direction: column;
      padding: var(--space-3);
    }
    .clients {
      flex: none;
      max-height: 22rem;
    }
    .is-adding .clients {
      max-height: none;
    }
    .has-selection .clients {
      display: none;
    }
    .middle {
      flex: none;
      height: 34rem;
    }
    .steps {
      flex: none;
    }
    .detail .card-body {
      overflow: visible;
    }
  }
</style>
