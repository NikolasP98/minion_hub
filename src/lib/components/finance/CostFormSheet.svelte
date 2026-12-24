<script lang="ts">
  import { untrack } from 'svelte';
  import { fetchJson } from '$lib/api/fetch-json';
  import { Banner, Button, DateInput, Input, SegmentedControl, Select } from '$lib/components/ui';
  import { FormField, Sheet } from '$lib/components/ui/foundations';
  import { isDay, monthRange, type CostCadence, type DayRange } from '$lib/finance/cost-allocation';
  import { costErrorText } from '$lib/finance/cost-errors';
  import { costTypeName } from '$lib/finance/cost-labels';
  import type { CostType } from '$lib/finance/cost-types';
  import * as m from '$lib/paraglide/messages';
  import type { CostView } from '$server/services/finance-costs.service';

  // Mounted per opening, so the fields seed once. Not registered with the assistant on purpose:
  // it would read the amounts, and salaries are among them.
  let {
    cost = null,
    types,
    currency,
    period,
    stockOn,
    onsaved,
    onclose,
  }: {
    cost?: CostView | null;
    types: CostType[];
    currency: string;
    period: DayRange;
    stockOn: boolean;
    /** Refreshes the page data; the write itself is done. */
    onsaved: () => void;
    onclose: () => void;
  } = $props();

  const seed = untrack(() => {
    const usable = types.filter((type) => type.enabled || type.id === cost?.typeId);
    const type = usable.find((t) => t.id === cost?.typeId) ?? usable[0];
    return {
      usable,
      typeId: type?.id ?? '',
      cadence: cost?.cadence ?? cadenceFor(type?.id),
      amount: cost ? String(cost.amount) : '',
      from: cost?.coversFrom ?? monthRange(period.from.slice(0, 7)).from,
      to: cost?.coversTo ?? monthRange(period.from.slice(0, 7)).to,
      lastMonth: cost?.cadence === 'monthly' ? (cost.coversTo?.slice(0, 7) ?? '') : '',
      note: cost?.note ?? '',
    };
  });

  let typeId = $state(seed.typeId);
  let cadence = $state<CostCadence>(seed.cadence);
  let amount = $state(seed.amount);
  let from = $state(seed.from);
  let to = $state(seed.to);
  let firstMonth = $state(seed.from.slice(0, 7));
  let lastMonth = $state(seed.lastMonth);
  let note = $state(seed.note);
  let saving = $state(false);
  let failure = $state<{ text: string; unknown: boolean } | null>(null);

  /** Rent and salaries usually repeat; electricity and water arrive as a bill. */
  function cadenceFor(id: string | undefined): CostCadence {
    return types.find((type) => type.id === id)?.kind === 'fixed' ? 'monthly' : 'once';
  }

  function pickType(id: string) {
    typeId = id;
    if (!cost) cadence = cadenceFor(id);
  }

  const days = $derived.by((): { coversFrom: string; coversTo: string | null } | null => {
    if (cadence === 'once')
      return isDay(from) && isDay(to) ? { coversFrom: from, coversTo: to } : null;
    if (!isDay(`${firstMonth}-01`) || (lastMonth && !isDay(`${lastMonth}-01`))) return null;
    return {
      coversFrom: `${firstMonth}-01`,
      coversTo: lastMonth ? monthRange(lastMonth).to : null,
    };
  });
  // After an unconfirmed answer a second click could record the same cost twice.
  const canSave = $derived(!!typeId && Number(amount) > 0 && days !== null && !failure?.unknown);

  async function save() {
    if (!canSave || saving || !days) return;
    saving = true;
    failure = null;
    const body = { typeId, cadence, amount: Number(amount), ...days, note: note.trim() || null };
    try {
      await fetchJson(cost ? `/api/finances/costs/${cost.id}` : '/api/finances/costs', {
        method: cost ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(cost ? { ...body, updatedAt: cost.updatedAt } : body),
      });
    } catch (e) {
      failure = costErrorText(e);
      if (failure.unknown) onsaved();
      return;
    } finally {
      saving = false;
    }
    onclose();
    onsaved();
  }
</script>

<Sheet open title={cost ? m.fin_costs_edit() : m.fin_costs_add()} size="sm" {onclose}>
  <div class="cost-form">
    <Select
      label={m.fin_costs_field_type()}
      value={typeId}
      options={seed.usable.map((type) => ({ value: type.id, label: costTypeName(type) }))}
      onchange={(value) => pickType(String(value))}
    />
    <FormField label={m.fin_costs_field_cadence()}>
      {#snippet children()}
        <SegmentedControl
          size="md"
          aria-label={m.fin_costs_field_cadence()}
          value={cadence}
          items={[
            { value: 'monthly', label: m.fin_costs_cadence_monthly() },
            { value: 'once', label: m.fin_costs_cadence_once() },
          ]}
          onValueChange={(value) => (cadence = value as CostCadence)}
        />
      {/snippet}
    </FormField>
    <Input
      label={m.fin_costs_field_amount({ currency: cost?.currency ?? currency })}
      type="number"
      inputmode="decimal"
      min="0.01"
      step="0.01"
      helper={m.fin_costs_amount_hint()}
      autocomplete="off"
      bind:value={amount}
    />
    {#if cadence === 'monthly'}
      <FormField label={m.fin_costs_field_from_month()}>
        {#snippet children(control)}
          <DateInput {...control} kind="month" placeholder="YYYY-MM" bind:value={firstMonth} />
        {/snippet}
      </FormField>
      <FormField label={m.fin_costs_field_to_month()} helper={m.fin_costs_to_month_hint()}>
        {#snippet children(control)}
          <DateInput
            {...control}
            kind="month"
            placeholder="YYYY-MM"
            min={firstMonth}
            bind:value={lastMonth}
          />
        {/snippet}
      </FormField>
    {:else}
      <FormField label={m.fin_costs_field_from()}>
        {#snippet children(control)}
          <DateInput {...control} bind:value={from} />
        {/snippet}
      </FormField>
      <FormField label={m.fin_costs_field_to()} helper={m.fin_costs_once_hint()}>
        {#snippet children(control)}
          <DateInput {...control} min={from} bind:value={to} />
        {/snippet}
      </FormField>
    {/if}
    <Input label={m.fin_costs_field_note()} maxlength={500} autocomplete="off" bind:value={note} />
    <ul class="hints t-caption">
      <li>{m.fin_costs_hint_materials()}</li>
      {#if stockOn}<li>{m.fin_costs_hint_stock()}</li>{/if}
    </ul>
    {#if failure}
      <Banner tone="danger" urgent ariaLabel={m.common_error()}>{failure.text}</Banner>
    {/if}
  </div>
  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={onclose}>{m.common_cancel()}</Button>
    <Button variant="primary" disabled={!canSave} loading={saving} onclick={save}>
      {m.common_save()}
    </Button>
  {/snippet}
</Sheet>

<style>
  .cost-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .hints {
    margin: 0;
    padding-left: var(--space-4);
    list-style: disc;
    color: var(--color-text-secondary);
  }
</style>
