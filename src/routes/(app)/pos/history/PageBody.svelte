<script lang="ts">
  import type { PageData as LoadedPageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import { History, Lock, Search } from 'lucide-svelte';
  import { instantMonthKey } from '$lib/time/zoned';
  import { Calendar, DayGrid } from '@event-calendar/core';
  import '@event-calendar/core/index.css';
  import '$lib/components/scheduling/calendar/ec-skin.css';
  import { languageTag } from '$lib/paraglide/runtime';
  import * as m from '$lib/paraglide/messages';
  import { PageHeader, Badge, Button, Input, EmptyState, iconSizes } from '$lib/components/ui';
  import { canAct } from '$lib/access/can.svelte';
  import { PageBody, PageShell, Sheet } from '$lib/components/ui/foundations';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import DataView from '$lib/components/data-view/DataView.svelte';
  import { appLocale, formatMoney } from '$lib/utils/format';
  import { dayTotals, shiftsOnDay } from './payments-fold';
  import ShiftDetail from './ShiftDetail.svelte';
  import PaymentSummaryTable from './PaymentSummaryTable.svelte';
  import { page } from '$app/state';
  import { afterNavigate, invalidate, replaceState } from '$app/navigation';

  type PageData = Granted<LoadedPageData['pos']>;
  let { data }: { data: PageData } = $props();
  const readOnlyReview = $derived(page.url.searchParams.get('review') === 'service-correction');
  type Ticket = PageData['tickets'][number];
  type Shift = PageData['shifts'][number];
  type View = PageData['view'];

  // Page-level search: filters every shift's own ticket table (ShiftDetail's
  // `search` pass-through) — the parent shifts table has no search of its own.
  let pageSearch = $state('');

  // ── View + the calendar's current position. Mirrored in `?view=`/`?date=`
  // like /pos/appointments, but shallow: every payment the month view needs
  // is already in `data.payments` (same 500-row window as the ticket list),
  // so changing the month never needs a server round trip. ──
  // svelte-ignore state_referenced_locally
  let view = $state<View>(data.view);
  // svelte-ignore state_referenced_locally
  let calendarDate = $state(data.day);

  // EventCalendar fires `datesSet` while it mounts — on a DIRECT load of
  // `?view=calendar` that is before SvelteKit's router exists, and
  // `replaceState` then throws ("$set of undefined"), aborting the whole app's
  // mount (no theme, no events — shipped in PR 529). The URL only needs syncing
  // once the first navigation has settled; the initial values came from it.
  let routerReady = false;
  afterNavigate(() => (routerReady = true));
  function syncUrl(nextView: View, nextDate: string) {
    if (!routerReady) return;
    const params = new URLSearchParams(page.url.searchParams);
    params.set('view', nextView);
    params.set('date', nextDate);
    replaceState(`${page.url.pathname}?${params}`, {});
  }
  function setView(next: View) {
    view = next;
    syncUrl(view, calendarDate);
  }

  function fmtTime(d: string | Date): string {
    return new Date(d).toLocaleString(appLocale(), { dateStyle: 'medium', timeStyle: 'short' });
  }
  function fmtDay(key: string): string {
    const [y, mo, d] = key.split('-').map(Number);
    return new Date(y, mo - 1, d).toLocaleDateString(appLocale(), { dateStyle: 'long' });
  }

  // `total` is a Postgres numeric (string); same per-row Number() coercion the
  // DataTable's own money aggregate uses. Voided tickets don't count.
  const shiftTotal = (rows: Ticket[]) =>
    rows.reduce((sum, t) => (t.status === 'void' ? sum : sum + Number(t.total)), 0);

  // Tickets grouped by shift, in `data.shifts`' own order (newest-first).
  const ticketsByShift = $derived.by(() => {
    const map = new Map<string, Ticket[]>();
    for (const t of data.tickets) map.set(t.shiftId, [...(map.get(t.shiftId) ?? []), t]);
    return map;
  });

  // Open-by-default: the shift still open, else the newest one (`data.shifts`
  // is newest-first already).
  const initialExpandedIds = (() => {
    const id = data.shifts.find((s) => !s.closedAt)?.id ?? data.shifts[0]?.id;
    return id ? [id] : [];
  })();

  const shiftColumns = $derived<DataColumn<Shift>[]>([
    { key: 'opened', label: m.pos_history_col_opened(), custom: true, accessor: (s) => s.openedAt },
    {
      key: 'closed',
      label: m.pos_history_col_closed(),
      custom: true,
      accessor: (s) => s.closedAt ?? '',
    },
    { key: 'cashier', label: m.pos_ticket_cashier(), accessor: (s) => s.openedByName ?? '—' },
    {
      key: 'tickets',
      label: m.pos_history_tab_tickets(),
      align: 'right',
      numeric: true,
      accessor: (s) => ticketsByShift.get(s.id)?.length ?? 0,
    },
    {
      key: 'total',
      label: m.pos_sell_total(),
      money: true,
      custom: true,
      align: 'right',
      accessor: (s) => shiftTotal(ticketsByShift.get(s.id) ?? []),
    },
    ...(data.emissionMode === 'shadow'
      ? [
          {
            key: 'sunat',
            label: m.pos_settings_col_sunat(),
            custom: true,
            sortable: false,
            accessor: (s: Shift) => sunatCounts(s).ok,
          } satisfies DataColumn<Shift>,
        ]
      : []),
  ]);

  // ── SUNAT per shift (spec 2026-10-15 T2): `accepted`/`pending` count as
  // issued, `rejected`/`error` as failed, a live ticket with no row as not
  // issued. "Reintentar" re-runs the close's emission for what is missing or
  // errored (I5), so a rejected document is never re-sent unchanged. ──
  function sunatCounts(s: Shift) {
    const live = (ticketsByShift.get(s.id) ?? []).filter((t) => t.status !== 'void');
    let ok = 0;
    let failed = 0;
    let missing = 0;
    for (const t of live) {
      if (t.emission === 'accepted' || t.emission === 'pending') ok++;
      else if (t.emission === 'rejected' || t.emission === 'error') failed++;
      else missing++;
    }
    const retriable = live.filter((t) => t.emission === 'error' || !t.emission).length;
    return { ok, failed, missing, retriable };
  }
  let retrying = $state<string | null>(null);
  async function retryEmission(s: Shift) {
    retrying = s.id;
    try {
      await fetch(`/api/pos/shifts/${s.id}/emit`, { method: 'POST' });
      await invalidate('pos:history');
    } finally {
      retrying = null;
    }
  }

  // ── Month calendar: one bold all-day event per day with its net total.
  // Per-method lines don't read cleanly in a 5.5rem month cell (ec-skin.css)
  // — the day Sheet below carries that detail instead. ──
  const dayFolds = $derived(dayTotals(data.payments, data.orgTz));
  const calendarEvents = $derived(
    Object.entries(dayFolds).map(([dayKey, fold]) => ({
      id: dayKey,
      start: dayKey,
      // Exclusive end = the next day: an all-day event without `end` is drawn
      // to the end of its week row.
      end: nextDay(dayKey),
      allDay: true,
      title: formatMoney(fold.total),
      classNames: ['ev-history-total'],
    })),
  );
  const nextDay = (dayKey: string) => {
    const [y, mo, d] = dayKey.split('-').map(Number);
    return keyOf(new Date(y, mo - 1, d + 1));
  };
  const keyOf = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  let calendar = $state<unknown>(null);
  // svelte-ignore state_referenced_locally -- seeds the calendar's initial
  // position once; later navigation moves via the calendar's own API, not
  // this reactive value.
  let options = $state<Record<string, unknown>>({
    date: calendarDate,
    view: 'dayGridMonth',
    locale: languageTag(),
    height: 'auto',
    dayMaxEvents: true,
    events: [],
    dateClick: (info: { dateStr: string }) => openDay(info.dateStr.slice(0, 10)),
    eventClick: (info: { event: { id: string | number } }) => openDay(String(info.event.id)),
    datesSet: (info: { view: { currentStart: Date } }) => {
      calendarDate = keyOf(info.view.currentStart);
      syncUrl(view, calendarDate);
    },
  });
  $effect(() => {
    options.events = calendarEvents;
  });
  $effect(() => {
    options.locale = languageTag();
  });

  // ── Day detail sheet ──
  let sheetOpen = $state(false);
  let selectedDayKey = $state<string | null>(null);
  function openDay(dayKey: string) {
    selectedDayKey = dayKey;
    sheetOpen = true;
  }
  const dayShifts = $derived.by(() => {
    if (!selectedDayKey) return [];
    const ids = shiftsOnDay(data.payments, data.orgTz, selectedDayKey);
    return data.shifts.filter((s) => ids.has(s.id));
  });
</script>

{#snippet totalCell(s: Shift)}
  <span class="tabular-nums">{formatMoney(shiftTotal(ticketsByShift.get(s.id) ?? []))}</span>
{/snippet}
{#snippet openedCell(s: Shift)}
  <span class="tabular-nums opened-cell">
    {#if data.lockedPeriods.includes(instantMonthKey(new Date(s.openedAt), data.finTz))}
      <span title={m.pos_tender_err_period_locked()}><Lock size={iconSizes.xs} /></span>
    {/if}
    {fmtTime(s.openedAt)}
  </span>
{/snippet}
{#snippet closedCell(s: Shift)}
  {#if !s.closedAt}
    <Badge variant="semantic" value="info" size="sm">{m.pos_sell_shift_status_open()}</Badge>
  {:else}
    <span class="tabular-nums">{fmtTime(s.closedAt)}</span>
  {/if}
{/snippet}
{#snippet sunatCell(s: Shift)}
  {@const c = sunatCounts(s)}
  <span class="sunat-cell">
    {#if c.ok}<Badge variant="semantic" value="success" size="sm"
        >{m.pos_history_emit_ok({ count: String(c.ok) })}</Badge
      >{/if}
    {#if c.failed}<Badge variant="semantic" value="error" size="sm"
        >{m.pos_history_emit_failed({ count: String(c.failed) })}</Badge
      >{/if}
    {#if c.missing}<Badge variant="neutral" size="sm"
        >{m.pos_history_emit_missing({ count: String(c.missing) })}</Badge
      >{/if}
    {#if !readOnlyReview && s.closedAt && c.retriable && canAct('pos', 'manage')}
      <Button
        variant="ghost"
        size="xs"
        type="button"
        disabled={retrying === s.id}
        onclick={() => retryEmission(s)}>{m.pos_history_emit_retry()}</Button
      >
    {/if}
  </span>
{/snippet}
{#snippet shiftExpanded(s: Shift)}
  <ShiftDetail
    shift={s}
    tickets={ticketsByShift.get(s.id) ?? []}
    methodTotals={data.methodTotals[s.id] ?? {}}
    neverArrivedAfterClose={data.neverArrivedAfterClose[s.id] ?? {}}
    search={pageSearch}
    {readOnlyReview}
  />
{/snippet}

<svelte:head><title>{m.pos_history_title()} — {m.nav_pos()}</title></svelte:head>

<PageShell archetype="collection" scroll="region" labelledBy="pos-history-title">
  <PageHeader
    documentTitle={false}
    titleId="pos-history-title"
    title={m.pos_history_title()}
    subtitle={m.pos_history_subtitle()}
  >
    {#snippet leading()}<History size={iconSizes.md} class="text-link shrink-0" />{/snippet}
  </PageHeader>

  <PageBody padding="compact" scroll="region">
    <DataView views={['table', 'calendar']} value={view} onchange={setView}>
      {#snippet children({ switcher, view: activeView })}
        <div class="hb-bar view-toolbar">
          <Input
            type="search"
            size="sm"
            bind:value={pageSearch}
            placeholder={m.data_table_search()}
            aria-label={m.data_table_search()}
            class="hb-search"
          >
            {#snippet leading()}<Search size={iconSizes.sm} />{/snippet}
          </Input>
          <span class="hb-switcher">{@render switcher()}</span>
        </div>

        {#if activeView === 'table'}
          <DataTable
            ariaLabel={m.pos_history_tab_shifts()}
            class="flex-1 min-h-0"
            variant="plain"
            columns={shiftColumns}
            data={data.shifts}
            getRowId={(s) => s.id}
            chrome={false}
            canEdit={false}
            emptyMessage={m.pos_history_empty_shifts()}
            cells={{ opened: openedCell, closed: closedCell, total: totalCell, sunat: sunatCell }}
            expandedContent={shiftExpanded}
            isExpandable={(s) => ticketsByShift.has(s.id) || !!data.methodTotals[s.id]}
            initialExpanded={initialExpandedIds}
          />
        {:else}
          <div class="hb-month">
            <Calendar bind:this={calendar} plugins={[DayGrid]} {options} />
          </div>
        {/if}
      {/snippet}
    </DataView>
  </PageBody>
</PageShell>

<Sheet
  bind:open={sheetOpen}
  title={selectedDayKey ? fmtDay(selectedDayKey) : ''}
  placement="right"
  size="lg"
>
  {#snippet children()}
    {#if selectedDayKey}
      {@const fold = dayFolds[selectedDayKey]}
      <div class="day-sheet">
        <PaymentSummaryTable total={fold?.total ?? 0} methodTotals={fold?.byMethod ?? {}} />
        {#if dayShifts.length === 0}
          <EmptyState title={m.pos_history_day_empty()} compact />
        {:else}
          {#each dayShifts as s (s.id)}
            <section class="day-shift">
              <h3 class="t-title">
                {fmtTime(s.openedAt)}{#if s.openedByName}<span class="dim">
                    · {s.openedByName}</span
                  >{/if}
              </h3>
              <ShiftDetail
                shift={s}
                tickets={ticketsByShift.get(s.id) ?? []}
                methodTotals={data.methodTotals[s.id] ?? {}}
                neverArrivedAfterClose={data.neverArrivedAfterClose[s.id] ?? {}}
                {readOnlyReview}
              />
            </section>
          {/each}
        {/if}
      </div>
    {/if}
  {/snippet}
</Sheet>

<style>
  .opened-cell {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
  }
  .sunat-cell {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-1);
  }
  /* `class` reaches past `Input`'s own component boundary onto its root
     element — scoped under the toolbar so it stays a targeted override, not
     an unscoped global. */
  .hb-bar :global(.hb-search) {
    width: 14rem;
  }
  .hb-switcher {
    margin-left: auto;
  }
  .dim {
    color: var(--color-text-tertiary);
  }
  .hb-month {
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    padding: var(--space-2);
  }
  .hb-month :global(.ec-event.ev-history-total) {
    font-weight: var(--font-weight-medium);
  }
  .day-sheet {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .day-shift {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
</style>
