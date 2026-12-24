<script lang="ts">
  import { Button } from '$lib/components/ui';
  import { centsInputValue } from '$lib/clinic/values';
  import * as m from '$lib/paraglide/messages';
  import { formatMoney } from '$lib/utils/format';
  import Fields from './Fields.svelte';

  type Kind = 'control' | 'treatment' | 'purchase' | 'payment' | 'refund' | 'reversal';
  type Entry = { kind: Kind; reference: string; date: string; amount: number };
  let { entries = [], readonly = false }: { entries?: Entry[]; readonly?: boolean } = $props();
  const labels: Record<Kind, () => string> = {
    control: m.clinic_flow_controls,
    treatment: m.clinic_flow_record_procedure,
    purchase: m.clinic_flow_sale_line,
    payment: m.clinic_flow_record_payment,
    refund: m.clinic_flow_refund,
    reversal: m.clinic_flow_reverse,
  };
  const kinds = (Object.keys(labels) as Kind[]).map((value) => ({ value, label: labels[value]() }));
  let nextId = 0;
  let draft: { id: number; entry: Entry }[] = $state([]);
  $effect(() => {
    draft = entries.map((entry) => ({ id: nextId++, entry }));
  });
  function add() {
    draft.push({ id: nextId++, entry: { kind: 'purchase', reference: '', date: '', amount: 0 } });
  }
</script>

{#if readonly}
  <ul>
    {#each entries as entry}
      <li>
        {labels[entry.kind]()} · {entry.reference}{entry.date ? ' · ' + entry.date : ''} · {formatMoney(
          entry.amount / 100,
          'PEN',
        )}
      </li>
    {/each}
  </ul>
{:else}
  {#each draft as { id, entry } (id)}
    <fieldset class="grid gap-2">
      <legend>{m.clinic_flow_paper_entry()}</legend>
      <Fields
        fields={[
          {
            name: 'paperKind',
            label: m.clinic_flow_paper_entry_type(),
            options: kinds,
            value: entry.kind,
          },
          {
            name: 'paperReference',
            label: m.clinic_flow_paper_ref(),
            value: entry.reference,
            required: true,
          },
          { name: 'paperDate', label: m.clinic_flow_paper_date(), type: 'date', value: entry.date },
          {
            name: 'paperAmount',
            label: m.clinic_flow_total(),
            value: centsInputValue(entry.amount),
          },
        ]}
      />
      <Button
        type="button"
        variant="ghost"
        onclick={() => (draft = draft.filter((row) => row.id !== id))}
        >{m.clinic_flow_paper_remove()}</Button
      >
    </fieldset>
  {/each}
  <Button type="button" variant="secondary" disabled={draft.length >= 100} onclick={add}
    >{m.clinic_flow_paper_add()}</Button
  >
{/if}
