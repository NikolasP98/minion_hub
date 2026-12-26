<script lang="ts">
  import { Card, EmptyState } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { clinicDate } from './dates';
  import type { PageData } from './$types';

  let {
    encounter,
    patient,
  }: {
    encounter: NonNullable<PageData['archivedEncounter']>;
    patient: string | null;
  } = $props();
  const fields = $derived(
    [
      { label: m.clinic_drafts_reason(), value: encounter.narrative.motivo_consulta },
      { label: m.clinic_source_control_reason(), value: encounter.narrative.motivo_control },
      { label: m.clinic_flow_evolution(), value: encounter.narrative.evolucion },
      { label: m.clinic_source_control_findings(), value: encounter.narrative.hallazgos },
      { label: m.clinic_source_control_instructions(), value: encounter.narrative.indicaciones },
      {
        label: m.clinic_source_control_suggested_date(),
        value: encounter.narrative.proximo_control_sugerido,
      },
      { label: m.clinic_flow_exam(), value: encounter.examination },
      { label: m.clinic_source_plan_observations(), value: encounter.planObservations },
    ].filter((field) => field.value),
  );
</script>

<Card class="grid gap-3">
  <h2 class="t-title">{m.clinic_source_encounter()}</h2>
  <p>{patient ?? m.clinic_reception_unnamed()}</p>
  <p class="t-caption">{m.clinic_source_snapshot({ date: clinicDate(encounter.snapshotAt) })}</p>
  <p>
    {encounter.event.kind === 'consultation'
      ? m.clinic_flow_consultation()
      : m.clinic_flow_control_visit()}
    · {encounter.event.reference}
    {#if encounter.event.kind === 'control'}
      · {m.clinic_source_visit_reference({ reference: encounter.event.consultation })}
    {/if}
    {#if encounter.event.at}
      · {clinicDate(encounter.event.at)}{/if}
    {#if encounter.event.status}
      · {encounter.event.status}{/if}
  </p>
  {#if fields.length}
    <dl class="grid gap-2">
      {#each fields as field (field.label)}
        <div>
          <dt class="t-label">{field.label}</dt>
          <dd class="whitespace-pre-wrap break-words">{field.value}</dd>
        </div>
      {/each}
    </dl>
  {/if}
  {#if encounter.diagnoses.length}
    <h3 class="t-label">{m.clinic_flow_diagnosis()}</h3>
    <ul class="grid gap-2">
      {#each encounter.diagnoses as diagnosis}
        <li>
          <p>
            {[diagnosis.descripcion, diagnosis.codigo_cie10, diagnosis.tipo_diagnostico]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {#if diagnosis.observacion}<p class="whitespace-pre-wrap break-words">
              {diagnosis.observacion}
            </p>{/if}
        </li>
      {/each}
    </ul>
  {:else if !fields.length}
    <EmptyState title={m.clinic_source_no_narrative()} />
  {/if}
</Card>
