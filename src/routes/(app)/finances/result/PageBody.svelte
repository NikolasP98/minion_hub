<script lang="ts">
  import {
    CalendarClock,
    ChevronLeft,
    ChevronRight,
    History,
    Pencil,
    Plus,
    Receipt,
    Scale,
    Trash2,
  } from 'lucide-svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { canAct, canViewPath } from '$lib/access/can.svelte';
  import { fetchJson } from '$lib/api/fetch-json';
  import DateRangeControls from '$lib/components/dashboard/DateRangeControls.svelte';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import CostFormSheet from '$lib/components/finance/CostFormSheet.svelte';
  import CostHistorySheet from '$lib/components/finance/CostHistorySheet.svelte';
  import CostTypesSheet from '$lib/components/finance/CostTypesSheet.svelte';
  import SalesSourceSheet from '$lib/components/finance/SalesSourceSheet.svelte';
  import { Badge, Button, EmptyState, iconSizes, PageHeader, Toggle } from '$lib/components/ui';
  import { ConfirmDialog, PageBody, PageShell } from '$lib/components/ui/foundations';
  import { monthOf, monthRange } from '$lib/finance/cost-allocation';
  import { costErrorText } from '$lib/finance/cost-errors';
  import { costTypeName, dayLabel, monthLabel, sourceName } from '$lib/finance/cost-labels';
  import { goto, invalidate } from '$lib/navigation';
  import * as m from '$lib/paraglide/messages';
  import { dateKeyAddMonths } from '$lib/time/zoned';
  import { formatMoney } from '$lib/utils/format';
  import type { CostView, FinanceResult } from '$server/services/finance-costs.service';

  let { result }: { result: FinanceResult } = $props();

  const money = (amount: number) => formatMoney(amount, result.currency);
  /** An amount that is taken off; zero stays without a sign. */
  const minus = (amount: number) => money(amount === 0 ? 0 : -amount);
  const typeName = (id: string) =>
    costTypeName(result.types.find((type) => type.id === id) ?? { id, label: '' });

  const month = $derived(monthRange(monthOf(result.from)));
  const periodLabel = $derived(
    result.from === result.to
      ? dayLabel(result.from)
      : result.from === month.from && result.to === month.to
        ? monthLabel(result.from)
        : m.fin_costs_range({ from: dayLabel(result.from), to: dayLabel(result.to) }),
  );

  function show(from: string, to: string) {
    goto(`/finances/result?${new URLSearchParams({ from, to })}`, {
      keepFocus: true,
      noScroll: true,
    });
  }
  function stepMonth(step: number) {
    const next = monthRange(monthOf(dateKeyAddMonths(month.from, step)!));
    show(next.from, next.to);
  }

  let showRemoved = $state(false);
  const removed = $derived(result.costs.filter((cost) => cost.voidedAt).length);
  const listed = $derived(result.costs.filter((cost) => showRemoved || !cost.voidedAt));
  const otherCurrency = $derived(
    result.costs.filter((cost) => !cost.voidedAt && cost.currency !== result.currency).length,
  );
  const tillPart = $derived(result.parts.some((part) => part.source === 'till'));
  /** The days in this period on which the source changes, with what goes wrong around them. */
  const sourceChanges = $derived(
    result.parts.flatMap(({ from, source }, i) => {
      if (i === 0 || source === result.parts[i - 1].source) return [];
      const day = dayLabel(from);
      return source === 'till'
        ? `${m.fin_source_to_till_on({ day })} ${m.fin_source_to_till_warn()}`
        : `${m.fin_source_to_invoices_on({ day })} ${m.fin_source_to_invoices_warn()}`;
    }),
  );
  const notes = $derived(
    [
      ...sourceChanges,
      tillPart && m.fin_result_till_other_pages(),
      result.cancelledTillSales > 0 &&
        m.fin_result_till_cancelled({ count: result.cancelledTillSales }),
      result.otherCurrencyTillSales > 0 &&
        m.fin_result_till_currency({ count: result.otherCurrencyTillSales }),
      result.unlinkedInvoices > 0 && m.fin_result_till_invoices({ count: result.unlinkedInvoices }),
      result.materials === null && m.fin_result_materials_off(),
      result.otherInvoiceCurrencies.length > 0 &&
        m.fin_result_invoice_currency({
          currencies: result.otherInvoiceCurrencies.join(', '),
          currency: result.currency,
        }),
      otherCurrency > 0 && m.fin_result_cost_currency({ count: otherCurrency }),
      result.unlinkedTillSales > 0 && m.fin_result_unlinked({ count: result.unlinkedTillSales }),
      result.voidedTillSales > 0 && m.fin_result_voided({ count: result.voidedTillSales }),
    ].filter((note) => note !== false),
  );

  // On a phone the amounts sit under the cost's name: three columns and the actions do not fit.
  const narrow = new MediaQuery('(max-width: 767.98px)');
  const allColumns = $derived<DataColumn<CostView>[]>([
    {
      key: 'cost',
      label: m.fin_costs_col_cost(),
      fill: true,
      width: 180,
      accessor: (cost) => typeName(cost.typeId),
    },
    {
      key: 'amount',
      label: m.fin_costs_col_amount(),
      align: 'right',
      width: 120,
      money: result.currency,
      cellClass: 'tabular-nums',
    },
    {
      key: 'counted',
      label: m.fin_costs_col_counted(),
      align: 'right',
      width: 170,
      money: result.currency,
      cellClass: 'tabular-nums',
    },
  ]);
  const columns = $derived(narrow.current ? allColumns.slice(0, 1) : allColumns);

  function covers(cost: CostView): string {
    if (cost.cadence === 'once')
      return cost.coversFrom === cost.coversTo
        ? dayLabel(cost.coversFrom)
        : m.fin_costs_range({ from: dayLabel(cost.coversFrom), to: dayLabel(cost.coversTo!) });
    const from = monthLabel(cost.coversFrom);
    return cost.coversTo
      ? m.fin_costs_every_month_range({ from, to: monthLabel(cost.coversTo) })
      : m.fin_costs_every_month_from({ from });
  }

  const canRecord = $derived(canAct('finance', 'edit'));
  const canRemove = $derived(canAct('finance', 'delete'));

  let form = $state<{ cost: CostView | null } | null>(null);
  let editingTypes = $state(false);
  let choosingSource = $state(false);
  let historyOf = $state<CostView | null>(null);
  let removing = $state<CostView | null>(null);

  let removeFailure = $state('');

  /** Offline, a reload would replace the page with an error, so it waits for the connection. */
  function refresh() {
    if (navigator.onLine) void invalidate('finances:result');
    else addEventListener('online', refresh, { once: true });
  }
  async function remove() {
    removeFailure = '';
    try {
      await fetchJson(`/api/finances/costs/${removing!.id}`, { method: 'DELETE' });
    } catch (e) {
      removeFailure = costErrorText(e).text;
      throw e;
    }
  }
</script>

{#snippet costCell(cost: CostView)}
  <span class="cost">
    <span class="cost-name">
      {typeName(cost.typeId)}
      {#if cost.voidedAt}
        <Badge variant="neutral">{m.fin_costs_removed()}</Badge>
      {:else if cost.currency !== result.currency}
        <Badge variant="semantic" value="warning">
          {m.fin_costs_other_currency({ currency: cost.currency })}
        </Badge>
      {/if}
    </span>
    {#if narrow.current}
      <span class="tabular-nums">{formatMoney(cost.amount, cost.currency)}</span>
    {/if}
    <span class="t-caption muted">{covers(cost)}</span>
    {#if narrow.current && !cost.voidedAt && cost.currency === result.currency && cost.counted !== cost.amount}
      <span class="t-caption muted">{m.fin_costs_col_counted()}: {money(cost.counted)}</span>
    {/if}
    {#if cost.note}<span class="t-caption muted">{cost.note}</span>{/if}
  </span>
{/snippet}
{#snippet amountCell(cost: CostView)}{formatMoney(cost.amount, cost.currency)}{/snippet}
{#snippet countedCell(cost: CostView)}
  {cost.voidedAt || cost.currency !== result.currency ? '—' : money(cost.counted)}
{/snippet}
{#snippet rowActions(cost: CostView)}
  {#if canRecord && !cost.voidedAt}
    <Button
      variant="ghost"
      size="xs"
      shape="icon"
      aria-label={m.fin_costs_edit()}
      onclick={() => (form = { cost })}
    >
      {#snippet icon()}<Pencil size={iconSizes.sm} />{/snippet}
    </Button>
  {/if}
  <Button
    variant="ghost"
    size="xs"
    shape="icon"
    aria-label={m.fin_costs_history()}
    onclick={() => (historyOf = cost)}
  >
    {#snippet icon()}<History size={iconSizes.sm} />{/snippet}
  </Button>
  {#if canRemove && !cost.voidedAt}
    <Button
      variant="ghost"
      size="xs"
      shape="icon"
      aria-label={m.common_remove()}
      onclick={() => {
        removeFailure = '';
        removing = cost;
      }}
    >
      {#snippet icon()}<Trash2 size={iconSizes.sm} />{/snippet}
    </Button>
  {/if}
{/snippet}
{#snippet chooseSource(label: string)}
  <Button variant="outline" size="sm" onclick={() => (choosingSource = true)}>{label}</Button>
{/snippet}
{#snippet useTill()}{@render chooseSource(m.fin_result_use_till())}{/snippet}
{#snippet addCost()}
  <Button variant="primary" size="sm" onclick={() => (form = { cost: null })}>
    {#snippet icon()}<Plus size={iconSizes.sm} />{/snippet}
    {m.fin_costs_add()}
  </Button>
{/snippet}

<!-- ph-no-capture: salaries are on this page, so analytics records nothing inside it. -->
<PageShell
  archetype="collection"
  scroll="region"
  labelledBy="finances-result-title"
  class="ph-no-capture"
>
  <PageHeader
    titleId="finances-result-title"
    title={m.fin_result_title()}
    subtitle={m.fin_result_subtitle()}
  >
    {#snippet leading()}<Scale size={iconSizes.md} class="text-link shrink-0" />{/snippet}
    {#snippet secondaryActions()}
      {#if result.tillOn || result.salesSource.length > 0}
        {@render chooseSource(m.fin_source_title())}
      {/if}
      {#if canRecord}
        <Button variant="outline" size="sm" onclick={() => (editingTypes = true)}>
          {m.fin_costs_types()}
        </Button>
      {/if}
    {/snippet}
    {#snippet primaryActions()}{#if canRecord}{@render addCost()}{/if}{/snippet}
  </PageHeader>

  <PageBody scroll="region" width="content">
    <div class="stack">
      <div class="period">
        <div class="month">
          <Button
            variant="outline"
            size="sm"
            shape="icon"
            aria-label={m.fin_result_prev_month()}
            onclick={() => stepMonth(-1)}
          >
            {#snippet icon()}<ChevronLeft size={iconSizes.sm} />{/snippet}
          </Button>
          <h2 class="t-title" aria-live="polite">{periodLabel}</h2>
          <Button
            variant="outline"
            size="sm"
            shape="icon"
            aria-label={m.fin_result_next_month()}
            onclick={() => stepMonth(1)}
          >
            {#snippet icon()}<ChevronRight size={iconSizes.sm} />{/snippet}
          </Button>
        </div>
        <DateRangeControls
          from={result.from}
          to={result.to}
          periods={[]}
          ranges={['1d', '7d', 'mtd', 'ytd']}
          defaultVisible={['1d', '7d', 'mtd', 'ytd']}
          timeZone={result.timezone}
          storageKey="finances.result"
          onChange={({ from, to }) => show(from, to)}
        />
      </div>

      <div class="cards">
        <section class="card statement" aria-label={m.fin_result_title()}>
          {#if result.state === 'future'}
            <EmptyState
              compact
              icon={CalendarClock}
              title={m.fin_result_future_title()}
              description={m.fin_result_future_text()}
            />
          {:else if result.state === 'no_sales_source'}
            <EmptyState
              compact
              icon={Receipt}
              title={m.fin_result_no_sales_title()}
              description={result.tillOn
                ? m.fin_result_no_sales_till_text()
                : m.fin_result_no_sales_text()}
              action={result.tillOn ? useTill : undefined}
            />
          {:else if result.state === 'till_off'}
            <EmptyState
              compact
              icon={Receipt}
              title={m.fin_result_till_off_title()}
              description={m.fin_result_till_off_text()}
            />
          {:else}
            <dl class="t-body">
              <div class="line">
                <dt>
                  {m.fin_result_sales()}
                  {#if result.salesSource.length > 0}
                    {#each result.parts as part (part.from)}
                      <span class="source t-caption">
                        {result.parts.length === 1
                          ? m.fin_source_is({ source: sourceName(part) })
                          : m.fin_source_part({
                              days: m.fin_costs_range({
                                from: dayLabel(part.from),
                                to: dayLabel(part.to),
                              }),
                              source: sourceName(part),
                            })}
                      </span>
                    {/each}
                  {/if}
                </dt>
                <dd>{money(result.sales)}</dd>
              </div>
              <div class="line">
                <dt>{m.fin_result_tax()}</dt>
                <dd>{minus(result.tax)}</dd>
              </div>
              <div class="line">
                <dt>
                  {m.fin_result_materials()}
                  {#if result.materials !== null && canViewPath('/stock/entries')}
                    <a class="t-caption" href="/stock/entries">{m.fin_result_materials_link()}</a>
                  {/if}
                </dt>
                <dd class:muted={result.materials === null}>
                  {result.materials === null ? m.fin_result_not_counted() : minus(result.materials)}
                </dd>
              </div>
              {#each [{ kind: 'fixed', label: m.fin_result_fixed(), amount: result.fixed }, { kind: 'variable', label: m.fin_result_variable(), amount: result.variable }] as group (group.kind)}
                <div class="line">
                  <dt>{group.label}</dt>
                  <dd>{minus(group.amount)}</dd>
                </div>
                {#each result.byType.filter((type) => type.kind === group.kind) as type (type.id)}
                  <div class="line part t-caption">
                    <dt>{costTypeName(type)}</dt>
                    <dd>{minus(type.amount)}</dd>
                  </div>
                {/each}
              {/each}
              <div class="line total t-heading" class:loss={result.result < 0}>
                <dt>{result.result < 0 ? m.fin_result_loss() : m.fin_result_result()}</dt>
                <dd>{money(result.result)}</dd>
              </div>
            </dl>
          {/if}
          {#if result.stillToCome > 0}
            <p class="t-caption muted">
              {m.fin_result_to_come({ amount: money(result.stillToCome) })}
            </p>
          {/if}
        </section>

        <div class="side">
          {#if result.coverage.length > 0}
            <section class="card" aria-labelledby="result-check">
              <h3 id="result-check" class="card-h">{m.fin_result_check_title()}</h3>
              <dl class="t-body">
                {#each result.coverage as type (type.id)}
                  <div class="line" class:missing={type.days < result.days}>
                    <dt>{costTypeName(type)}</dt>
                    <dd>
                      {type.days < result.days
                        ? m.fin_result_check_days({ days: type.days, total: result.days })
                        : m.fin_result_check_done()}
                    </dd>
                  </div>
                {/each}
              </dl>
              {#if result.coverage.some((type) => type.days < result.days)}
                <p class="t-caption muted">{m.fin_result_check_hint()}</p>
              {/if}
            </section>
          {/if}
          {#if notes.length > 0}
            <section class="card" aria-labelledby="result-notes">
              <h3 id="result-notes" class="card-h">{m.fin_result_attention_title()}</h3>
              <ul class="notes t-caption">
                {#each notes as note (note)}<li>{note}</li>{/each}
              </ul>
            </section>
          {/if}
        </div>
      </div>

      <section class="card list" aria-labelledby="result-costs">
        <div class="list-h">
          <h3 id="result-costs" class="card-h">{m.fin_costs_title()}</h3>
          {#if removed > 0}
            <Toggle label={m.fin_costs_show_removed()} size="sm" bind:checked={showRemoved} />
          {/if}
        </div>
        {#if listed.length === 0}
          <EmptyState
            compact
            icon={Receipt}
            title={m.fin_costs_empty()}
            description={m.fin_costs_empty_hint()}
          />
        {:else}
          <DataTable
            ariaLabel={m.fin_costs_title()}
            variant="plain"
            data={listed}
            {columns}
            getRowId={(cost) => cost.id}
            {rowActions}
            rowActionsMode="always"
            rowActionsWidth={104}
            cells={{ cost: costCell, amount: amountCell, counted: countedCell }}
          />
        {/if}
      </section>
    </div>
  </PageBody>

  {#if form}
    <CostFormSheet
      cost={form.cost}
      types={result.types}
      currency={result.currency}
      period={result}
      stockOn={result.materials !== null}
      onsaved={refresh}
      onclose={() => (form = null)}
    />
  {/if}
  {#if editingTypes}
    <CostTypesSheet types={result.types} onsaved={refresh} onclose={() => (editingTypes = false)} />
  {/if}
  {#if choosingSource}
    <SalesSourceSheet
      list={result.salesSource}
      month={monthOf(result.from)}
      today={result.today}
      tillOn={result.tillOn}
      taxRate={result.taxRate}
      onsaved={refresh}
      onclose={() => (choosingSource = false)}
    />
  {/if}
  {#if historyOf}
    <CostHistorySheet cost={historyOf} types={result.types} onclose={() => (historyOf = null)} />
  {/if}
  {#if removing}
    <ConfirmDialog
      open
      title={m.fin_costs_remove_title()}
      message={m.fin_costs_remove_text()}
      confirmLabel={m.common_remove()}
      failureMessage={removeFailure}
      tone="danger"
      onconfirm={remove}
      onconfirmed={() => {
        removing = null;
        refresh();
      }}
      onclose={() => {
        removing = null;
        if (removeFailure) refresh();
      }}
    >
      {#snippet details()}
        {#if removing}
          <p>
            {typeName(removing.typeId)} · {formatMoney(removing.amount, removing.currency)}<br />
            <span class="t-caption muted">{covers(removing)}</span>
          </p>
        {/if}
      {/snippet}
    </ConfirmDialog>
  {/if}
</PageShell>

<style>
  .stack,
  .side {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-width: 0;
  }
  .period {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .month {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .cards {
    display: grid;
    grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
    align-items: start;
    gap: var(--space-4);
  }
  .card {
    min-width: 0;
    padding: var(--space-card);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    background: var(--color-surface-1);
  }
  .card-h {
    font-size: var(--font-size-caption);
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--color-text-secondary);
  }
  dl {
    margin: 0;
  }
  .line {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-2) 0;
  }
  dt a {
    display: block;
    color: var(--color-link);
  }
  .source {
    display: block;
    color: var(--color-text-secondary);
  }
  dd {
    margin: 0;
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .part {
    padding: 0 0 var(--space-1) var(--space-4);
    color: var(--color-text-secondary);
  }
  .total {
    margin-top: var(--space-2);
    padding-top: var(--space-3);
    border-top: 1px solid var(--color-border-strong);
    font-weight: 600;
  }
  .loss dd {
    color: var(--color-danger-fg);
  }
  .missing dd {
    color: var(--color-warning-fg);
  }
  .muted {
    color: var(--color-text-secondary);
  }
  .notes {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    margin: var(--space-2) 0 0;
    padding-left: var(--space-4);
    list-style: disc;
  }
  .list-h {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    margin-bottom: var(--space-2);
  }
  .cost {
    display: flex;
    flex-direction: column;
    min-width: 0;
    white-space: normal;
  }
  .cost-name {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  @media (max-width: 767.98px) {
    .cards {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
