<script lang="ts">
  import { laboratoryFields, vitalFields, type Exam } from '$lib/clinic/exam-fields';
  import * as m from '$lib/paraglide/messages';
  import Fields from './Fields.svelte';

  let { measures = {}, readonly = false }: { measures?: Exam; readonly?: boolean } = $props();
  const groups = [
    { label: m.clinic_flow_exam_measurements, fields: vitalFields },
    { label: m.clinic_flow_exam_labs, fields: laboratoryFields },
  ];
</script>

{#each groups as group (group.label)}
  {#if readonly}
    {#if group.fields.some((field) => measures[field])}
      <h4 class="t-title">{group.label()}</h4>
      <dl class="grid gap-1">
        {#each group.fields as field (field)}
          {#if measures[field]}<div>
              <dt>{m[`clinic_flow_${field}`]()}</dt>
              <dd>{measures[field]}</dd>
            </div>{/if}
        {/each}
      </dl>
    {/if}
  {:else}
    <details>
      <summary class="t-label">{group.label()}</summary>
      <div class="grid gap-2 md:grid-cols-2">
        <Fields
          fields={group.fields.map((field) => ({
            name: `measure_${field}`,
            label: m[`clinic_flow_${field}`](),
            value: measures[field],
          }))}
        />
      </div>
    </details>
  {/if}
{/each}
