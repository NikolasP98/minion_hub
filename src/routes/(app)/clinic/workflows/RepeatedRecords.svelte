<script lang="ts">
  import { untrack } from 'svelte';
  import { Button } from '$lib/components/ui';
  import {
    repeatedGroups,
    type RepeatedRecords,
    type RepeatedGroup,
    type RepeatedField,
  } from '$lib/clinic/repeated-records';
  import * as m from '$lib/paraglide/messages';
  import Fields from './Fields.svelte';

  let {
    group,
    records,
    readonly = false,
  }: { group: RepeatedGroup; records?: RepeatedRecords; readonly?: boolean } = $props();
  const titles = {
    allergies: m.clinic_flow_allergies,
    nutrition: m.clinic_flow_nutrition,
    hospitalizations: m.clinic_flow_hospitalizations,
    substanceUse: m.clinic_flow_substance_use,
    diagnoses: m.clinic_flow_diagnosis,
  };
  const labels: Record<RepeatedField, () => string> = {
    substance: m.clinic_flow_substance,
    reaction: m.clinic_flow_reaction,
    severity: m.clinic_flow_severity,
    observation: m.clinic_flow_observation,
    habit: m.clinic_flow_habit,
    frequency: m.clinic_flow_frequency,
    reason: m.clinic_drafts_reason,
    facility: m.clinic_flow_facility,
    startedOn: m.clinic_flow_started_on,
    endedOn: m.clinic_flow_ended_on,
    type: m.clinic_flow_paper_type,
    name: m.clinic_flow_substance,
    amount: m.clinic_flow_quantity,
    description: m.clinic_flow_diagnosis,
    code: m.clinic_flow_diagnosis_code,
  };
  let next = 0;
  let rows = $state(
    untrack(() => (records?.[group] ?? []).map((record) => ({ id: next++, record }))),
  );
  const keys = $derived(repeatedGroups[group]);
</script>

{#if readonly}
  {#if records?.[group]?.length}
    <h4 class="t-label">{titles[group]()}</h4>
    <ul>
      {#each records[group] ?? [] as row}
        <li>
          {keys.flatMap((key) => (row[key] ? [`${labels[key]()} ${row[key]}`] : [])).join(' · ')}
        </li>
      {/each}
    </ul>
  {/if}
{:else}
  <fieldset class="grid gap-2">
    <legend class="t-label">{titles[group]()}</legend>
    <input type="hidden" name={`repeated_${group}`} value="1" />
    {#each rows as row, index (row.id)}
      <div class="grid gap-2">
        <Fields
          fields={keys.map((key) => ({
            name: `repeated_${group}_${key}`,
            label: labels[key](),
            value: row.record[key],
            type: key === 'startedOn' || key === 'endedOn' ? 'date' : undefined,
          }))}
        />
        <Button
          type="button"
          variant="ghost"
          onclick={() => (rows = rows.filter((item) => item.id !== row.id))}
        >
          {m.clinic_flow_remove_record({ number: String(index + 1) })}
        </Button>
      </div>
    {/each}
    <div>
      <Button
        type="button"
        variant="secondary"
        disabled={rows.length >= 30}
        onclick={() => (rows = [...rows, { id: next++, record: {} }])}
      >
        {m.clinic_flow_add_record({ group: titles[group]() })}
      </Button>
    </div>
  </fieldset>
{/if}
