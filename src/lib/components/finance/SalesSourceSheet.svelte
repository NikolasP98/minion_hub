<script lang="ts">
  import { untrack } from 'svelte';
  import { fetchJson } from '$lib/api/fetch-json';
  import { Banner, Button, DateInput, SegmentedControl } from '$lib/components/ui';
  import { FormField, Sheet } from '$lib/components/ui/foundations';
  import CostFailure from './CostFailure.svelte';
  import { monthOf } from '$lib/finance/cost-allocation';
  import { costErrorText, SOURCE_WORDS } from '$lib/finance/cost-errors';
  import { dayLabel, monthLabel, sourceName } from '$lib/finance/cost-labels';
  import {
    chooseSource,
    isMonth,
    sourceOfMonth,
    type SalesSource,
    type SourceEntry,
  } from '$lib/finance/sales-source';
  import * as m from '$lib/paraglide/messages';
  import { reserveCorner } from '$lib/state/ui/corner-reserve.svelte';
  import { dateKeyAddMonths } from '$lib/time/zoned';

  // Mounted per opening, so the fields seed once.
  let {
    list,
    month,
    today,
    tillOn,
    taxRate,
    onsaved,
    onclose,
  }: {
    /** Every choice so far. Empty = invoices for every month. */
    list: SourceEntry[];
    /** The month the person is looking at. */
    month: string;
    today: string;
    tillOn: boolean;
    /** The tax rate a till chosen now would keep. */
    taxRate: number;
    onsaved: () => void;
    onclose: () => void;
  } = $props();

  const seed = untrack(() => {
    const last = monthOf(dateKeyAddMonths(`${monthOf(today)}-01`, 1)!);
    return { list, last, from: month < last ? month : last };
  });
  let source = $state<SalesSource>(untrack(() => (tillOn ? 'till' : 'invoices')));
  let from = $state(seed.from);
  let saving = $state(false);
  let failure = $state<{ text: string; unknown: boolean } | null>(null);

  const validMonth = $derived(isMonth(from) && from <= seed.last);
  const next = $derived(validMonth ? chooseSource(seed.list, source, from, taxRate) : null);
  const changes = $derived(next !== null && JSON.stringify(next) !== JSON.stringify(seed.list));
  /** All months in a row, so the person sees which ones change and which stay. */
  const spans = $derived.by(() => {
    const entries = next ?? [];
    if (entries.length === 0)
      return [{ months: m.fin_source_every_month(), source: m.fin_source_invoices() }];
    const label = (key: string) => monthLabel(`${key}-01`);
    const before = (entry: SourceEntry) => monthLabel(dateKeyAddMonths(`${entry.from}-01`, -1)!);
    return [
      {
        months: m.fin_source_until({ month: before(entries[0]) }),
        source: m.fin_source_invoices(),
      },
      ...entries.map((entry, i) => {
        const following = entries[i + 1];
        return {
          months: following
            ? m.fin_source_months({ from: label(entry.from), to: before(following) })
            : m.fin_source_from({ month: label(entry.from) }),
          source: sourceName(entry),
        };
      }),
    ];
  });
  /** What can be missing or count twice around the new change. */
  const warning = $derived.by(() => {
    if (!changes) return null;
    const previous = sourceOfMonth(seed.list, monthOf(dateKeyAddMonths(`${from}-01`, -1)!));
    if (previous.source === source) return null;
    const day = dayLabel(`${from}-01`);
    return source === 'till'
      ? `${m.fin_source_to_till_on({ day })} ${m.fin_source_to_till_warn()}`
      : `${m.fin_source_to_invoices_on({ day })} ${m.fin_source_to_invoices_warn()}`;
  });
  const canSave = $derived(changes && !failure?.unknown);

  async function save() {
    if (!canSave || saving) return;
    saving = true;
    failure = null;
    try {
      await fetchJson('/api/finances/costs/sales-source', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source, from, expected: seed.list }),
      });
    } catch (e) {
      failure = costErrorText(e, SOURCE_WORDS);
      return;
    } finally {
      saving = false;
    }
    onclose();
    onsaved();
  }

  /** After a failure the choice may differ from what this form was opened with. */
  function close() {
    onclose();
    if (failure) onsaved();
  }

  // Keeps the floating assistant off this sheet's Save button.
  $effect(() => reserveCorner(56 + 12));
</script>

<Sheet
  open
  title={m.fin_source_title()}
  description={m.fin_source_hint()}
  size="sm"
  dismissible={!saving}
  hideClose={saving}
  onclose={close}
>
  <div class="form">
    <FormField
      label={m.fin_source_field()}
      helper={source === 'till' ? m.fin_source_till_help() : m.fin_source_invoices_help()}
    >
      {#snippet children()}
        <SegmentedControl
          size="md"
          aria-label={m.fin_source_field()}
          value={source}
          items={[
            { value: 'invoices', label: m.fin_source_invoices() },
            { value: 'till', label: m.fin_source_till(), disabled: !tillOn },
          ]}
          onValueChange={(value) => (source = value as SalesSource)}
        />
      {/snippet}
    </FormField>
    {#if !tillOn}<p class="t-caption muted">{m.fin_source_error_till_off()}</p>{/if}
    <FormField label={m.fin_source_month()} helper={m.fin_source_month_help()}>
      {#snippet children(control)}
        <DateInput
          {...control}
          kind="month"
          placeholder="YYYY-MM"
          max={seed.last}
          bind:value={from}
        />
      {/snippet}
    </FormField>
    {#if next}
      <section aria-labelledby="source-after">
        <h3 id="source-after" class="t-label">{m.fin_source_after()}</h3>
        <dl class="t-body">
          {#each spans as span (span.months)}
            <dt>{span.months}</dt>
            <dd>{span.source}</dd>
          {/each}
        </dl>
        {#if !changes}<p class="t-caption muted">{m.fin_source_same()}</p>{/if}
      </section>
    {:else}
      <p class="t-caption muted">{m.fin_source_error_invalid()}</p>
    {/if}
    {#if warning}
      <Banner tone="warning" ariaLabel={m.fin_result_attention_title()}>{warning}</Banner>
    {/if}
    {#if failure}<CostFailure text={failure.text} />{/if}
  </div>
  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={close}>{m.common_cancel()}</Button>
    <Button variant="primary" disabled={!canSave} loading={saving} onclick={save}>
      {m.common_save()}
    </Button>
  {/snippet}
</Sheet>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  dl {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--space-2) var(--space-3);
    margin: var(--space-2) 0;
  }
  dt,
  .muted {
    color: var(--color-text-secondary);
  }
  dd {
    margin: 0;
  }
</style>
