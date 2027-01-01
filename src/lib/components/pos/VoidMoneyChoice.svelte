<script lang="ts">
  /** "What happened to the money?" for one sale. Nothing is preselected. */
  import { Checkbox, Radio } from '@minion-stack/ui';
  import * as m from '$lib/paraglide/messages';
  import { formatMoney } from '$lib/utils/format';
  import {
    asksAboutRest,
    canBeMissing,
    type ArrivedOutcome,
    type MoneyAnswer,
    type SaleFacts,
  } from './void-sale';

  let { sale, answer = $bindable() }: { sale: SaleFacts; answer: MoneyAnswer } = $props();

  const uid = $props.id();
  const candidates = $derived(canBeMissing(sale));
  const arrived: { value: ArrivedOutcome; label: string; help?: string }[] = $derived([
    { value: 'returned', label: m.pos_void_returned(), help: m.pos_void_returned_help() },
    {
      value: 'credit',
      label: m.pos_void_credit(),
      help: sale.hasClient ? undefined : m.pos_void_credit_no_client(),
    },
    { value: 'kept', label: m.pos_void_kept() },
  ]);
  const paid = $derived(
    sale.payments.map((p) => `${p.method} ${formatMoney(p.amount, sale.currency)}`).join(' + '),
  );
</script>

{#snippet arrivedOptions(name: string, value: string | null, pick: (v: ArrivedOutcome) => void)}
  {#each arrived as o (o.value)}
    <Radio
      {name}
      value={o.value}
      label={o.label}
      helper={o.help}
      disabled={o.value === 'credit' && !sale.hasClient}
      group={value ?? ''}
      onchange={() => pick(o.value)}
    />
  {/each}
{/snippet}

<fieldset class="money">
  <legend class="t-label">{m.pos_void_money_question()}</legend>
  <p class="t-caption">{m.pos_void_paid_with({ payments: paid })}</p>
  {#if sale.payments.some((p) => p.storedValue)}
    <p class="t-caption">{m.pos_void_credit_hint()}</p>
  {/if}
  {@render arrivedOptions(`${uid}-money`, answer.outcome, (v) => (answer.outcome = v))}
  {#if candidates.length}
    <Radio
      name={`${uid}-money`}
      value="never_arrived"
      label={m.pos_void_never_arrived()}
      helper={m.pos_void_never_arrived_help()}
      group={answer.outcome ?? ''}
      onchange={() => (answer.outcome = 'never_arrived')}
    />
  {/if}
</fieldset>

{#if answer.outcome === 'never_arrived' && candidates.length > 1}
  <fieldset class="money">
    <legend class="t-label">{m.pos_void_which_missing()}</legend>
    {#each candidates as p (p.id)}
      <Checkbox
        label={`${p.method} ${formatMoney(p.amount, sale.currency)}`}
        bind:checked={
          () => answer.missing.includes(p.id),
          (on) =>
            (answer.missing = on
              ? [...answer.missing, p.id]
              : answer.missing.filter((id) => id !== p.id))
        }
      />
    {/each}
  </fieldset>
{/if}

{#if asksAboutRest(sale, answer)}
  <fieldset class="money">
    <legend class="t-label">{m.pos_void_rest_question()}</legend>
    {@render arrivedOptions(`${uid}-rest`, answer.rest, (v) => (answer.rest = v))}
  </fieldset>
{/if}

<style>
  .money {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    margin: var(--space-3) 0 0;
    padding: 0;
    border: 0;
  }
</style>
