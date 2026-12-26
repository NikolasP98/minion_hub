<script lang="ts">
  import * as m from '$lib/paraglide/messages';
  import type { PageData } from './$types';

  type Entry = NonNullable<PageData['archivedEncounter']>['antecedents'][number];
  let {
    entries,
    changes,
    prior,
    first,
  }: {
    entries: Entry[];
    changes: Entry['field'][];
    prior: Entry[];
    first: boolean;
  } = $props();

  const previousByField = $derived(new Map(prior.map((entry) => [entry.field, entry])));

  const headings = {
    alcohol: m.clinic_source_alcohol,
    tabaco: m.clinic_source_tobacco,
    actividad_fisica: m.clinic_source_physical_activity,
    consumo_agua: m.clinic_source_water_intake,
    horas_sueno: m.clinic_source_sleep_hours,
    antecedentes_patologicos: m.clinic_source_medical_history,
    antecedentes_quirurgicos: m.clinic_source_surgical_history,
    medicacion_actual: m.clinic_source_medication,
    alergias: m.clinic_flow_allergies,
    sustancias: m.clinic_flow_substance_use,
    alimentarios: m.clinic_flow_nutrition,
    hospitalizaciones: m.clinic_flow_hospitalizations,
  };

  const fields = {
    sustancia: m.clinic_flow_substance,
    reaccion: m.clinic_flow_reaction,
    gravedad: m.clinic_flow_severity,
    tipo_sustancia: m.clinic_source_substance_type,
    nombre_sustancia: m.clinic_flow_substance,
    frecuencia: m.clinic_flow_frequency,
    cantidad: m.clinic_source_quantity,
    tipo_habito: m.clinic_flow_habit,
    motivo: m.clinic_drafts_reason,
    centro: m.clinic_flow_facility,
    fecha_inicio: m.clinic_flow_started_on,
    fecha_fin: m.clinic_flow_ended_on,
    observacion: m.clinic_flow_observation,
  };

  type Field = keyof typeof fields;
  const fieldOrder = Object.keys(fields) as Field[];
</script>

<h3 class="t-title">{m.clinic_source_antecedents_at_visit()}</h3>
<dl class="grid gap-3">
  {#each entries as entry (entry.field)}
    <div class="grid gap-1">
      <dt class="t-label">{headings[entry.field]()}</dt>
      <dd>
        {@render documentedEntry(entry)}
        {#if !first && changes.includes(entry.field)}
          {@const previous = previousByField.get(entry.field)}
          <p class="t-label">{m.clinic_source_antecedent_changed()}</p>
          {#if previous}
            <div class="grid gap-1">
              <p class="t-label">{m.clinic_source_prior_antecedent()}</p>
              {@render documentedEntry(previous)}
            </div>
          {/if}
        {/if}
      </dd>
    </div>
  {/each}
</dl>

{#snippet documentedEntry(entry: Entry)}
  <p class="t-caption">{m.clinic_source_visit_reference({ reference: entry.reference })}</p>
  {#if entry.retired}
    <p>{m.clinic_source_antecedent_retired()}</p>
  {:else if entry.value !== null}
    <p class="whitespace-pre-wrap break-words">{entry.value}</p>
  {:else if entry.rows}
    <ul class="grid gap-2">
      {#each entry.rows as row}
        <li>
          {#if fieldOrder.some((field) => row[field])}
            <dl class="grid gap-1">
              {#each fieldOrder as field (field)}
                {#if row[field]}
                  <div>
                    <dt class="t-caption">{fields[field]()}</dt>
                    <dd class="whitespace-pre-wrap break-words">{row[field]}</dd>
                  </div>
                {/if}
              {/each}
            </dl>
          {:else}
            <p>{m.clinic_source_antecedent_unreadable()}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}
