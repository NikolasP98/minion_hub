<script lang="ts">
  import { Card, EmptyState } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { clinicDate } from './dates';
  import ExamFields from './ExamFields.svelte';
  import type { PageData } from './$types';

  let {
    encounter,
    patient,
  }: {
    encounter: NonNullable<PageData['archivedEncounter']>;
    patient: string | null;
  } = $props();
  let privateContent: HTMLElement | undefined = $state();

  function concealArchive() {
    // Hide synchronously before the browser can freeze this document.
    if (privateContent) privateContent.hidden = true;
  }

  function reauthorizeRestoredArchive(event: PageTransitionEvent) {
    if (event.persisted) window.location.reload();
  }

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

<svelte:window onpagehide={concealArchive} onpageshow={reauthorizeRestoredArchive} />

<article bind:this={privateContent}>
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
    {/if}
    {#if Object.keys(encounter.measurements).length}
      <h3 class="t-title">{m.clinic_source_exam_results()}</h3>
      <ExamFields measures={encounter.measurements} readonly />
    {/if}
    {#if encounter.recommendations.length}
      <h3 class="t-title">{m.clinic_source_recommended_treatments()}</h3>
      <ul class="grid gap-2">
        {#each encounter.recommendations as recommendation (recommendation.reference)}
          <li>
            <p>{recommendation.label ?? m.clinic_source_unidentified_treatment()}</p>
            <p class="t-caption">
              {m.clinic_source_recommendation_ref({ reference: recommendation.reference })}
              {#if recommendation.estado}
                · {recommendation.estado}{/if}
            </p>
            {#if recommendation.observacion}<p class="whitespace-pre-wrap break-words">
                {recommendation.observacion}
              </p>{/if}
            {#if recommendation.motivo_no_aceptacion}<p class="whitespace-pre-wrap break-words">
                {recommendation.motivo_no_aceptacion}
              </p>{/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if encounter.performed.length}
      <h3 class="t-title">{m.clinic_source_performed_treatments()}</h3>
      <ul class="grid gap-2">
        {#each encounter.performed as performed (performed.reference)}
          <li>
            <p>{performed.label ?? m.clinic_source_unidentified_treatment()}</p>
            <p class="t-caption">
              {m.clinic_source_procedure_ref({ reference: performed.reference })}
              {#if performed.recommendation}
                · {m.clinic_source_recommendation_ref({ reference: performed.recommendation })}{/if}
              {#if performed.occurred}
                · {clinicDate(performed.occurred)}{/if}
              {#if performed.session}
                · {m.clinic_source_session({ number: performed.session })}{/if}
            </p>
            {#if performed.observation}<p class="whitespace-pre-wrap break-words">
                {performed.observation}
              </p>{/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if !fields.length && !encounter.diagnoses.length && !Object.keys(encounter.measurements).length && !encounter.recommendations.length && !encounter.performed.length}
      <EmptyState title={m.clinic_source_no_narrative()} />
    {/if}
  </Card>
</article>
