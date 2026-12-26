<script lang="ts">
  import { examFields, type ExamField } from '$lib/clinic/exam-fields';
  import { Button, Card, EmptyState } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { clinicDate } from './dates';
  import ArchiveFilingPreparation from './ArchiveFilingPreparation.svelte';
  import ArchivedAntecedents from './ArchivedAntecedents.svelte';
  import ExamFields from './ExamFields.svelte';
  import type { ActionData, PageData } from './$types';

  let {
    encounter,
    patient,
    history,
    caseId,
    filingOffer,
    filing,
    filingRequest,
  }: {
    encounter: NonNullable<PageData['archivedEncounter']>;
    patient: string | null;
    history: PageData['importedHistory'];
    caseId: string;
    filingOffer: string | null;
    filing?: NonNullable<ActionData>['archiveFiling'];
    filingRequest: string;
  } = $props();
  let privateContent: HTMLElement | undefined = $state();

  function concealArchive() {
    // Hide synchronously before the browser can freeze this document.
    if (privateContent) privateContent.hidden = true;
  }

  function reauthorizeRestoredArchive(event: PageTransitionEvent) {
    if (event.persisted) window.location.reload();
  }

  const measurementUnits: Partial<Record<ExamField, () => string>> = {
    systolic: () => 'mmHg',
    diastolic: () => 'mmHg',
    heart_rate: m.clinic_source_beats_per_minute,
    respiratory_rate: m.clinic_source_breaths_per_minute,
    temperature: () => '°C',
    weight: () => 'kg',
    height: () => 'm',
    abdominal: () => 'cm',
    neck: () => 'cm',
    upper_abdominal: () => 'cm',
    middle_abdominal: () => 'cm',
    lower_abdominal: () => 'cm',
    limb: () => 'cm',
    glans: () => 'cm',
  };

  const showFiling = $derived(
    filing &&
      filing.grantId === filingOffer &&
      filing.caseId === caseId &&
      filing.encounter.snapshotAt === encounter.snapshotAt &&
      filing.encounter.event.kind === encounter.event.kind &&
      filing.encounter.event.reference === encounter.event.reference,
  );
  const parent = $derived(
    encounter.event.kind === 'control' &&
      history?.canOpenDetail &&
      history.events.some(
        (event) =>
          event.kind === 'consultation' && event.reference === encounter.event.consultation,
      )
      ? encounter.event.consultation
      : null,
  );
  const folderFields = $derived(
    [
      { label: m.clinic_source_folder(), value: history?.folder?.code },
      { label: m.clinic_source_physical_code(), value: history?.folder?.physicalCode },
      { label: m.clinic_source_storage_location(), value: history?.folder?.location },
    ].filter((field) => field.value),
  );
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
  {#if filing && showFiling}
    <ArchiveFilingPreparation {filing} />
  {:else}
    {@render archivedDetails()}
  {/if}
</article>

{#snippet archivedDetails()}
  <Card class="grid gap-3">
    <h2 class="t-title">{m.clinic_source_encounter()}</h2>
    <p>{patient ?? m.clinic_reception_unnamed()}</p>
    <p class="t-caption">
      {m.clinic_source_snapshot({ date: clinicDate(encounter.snapshotAt) })}
    </p>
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
    {#if filingOffer && encounter.event.kind === 'control'}
      <form
        method="POST"
        action={`?/prepareArchiveFiling&${new URLSearchParams({ case: caseId, archive: `control:${encounter.event.reference}` })}`}
      >
        <input type="hidden" name="approval" value={filingOffer} />
        <input type="hidden" name="requestId" value={filingRequest} />
        <Button type="submit" variant="secondary">{m.clinic_source_prepare_filing()}</Button>
      </form>
    {/if}
    {#if parent}
      <div>
        <Button
          variant="secondary"
          size="sm"
          data-sveltekit-preload-data="off"
          data-sveltekit-reload="true"
          href={`/clinic/workflows?${new URLSearchParams({ case: caseId, archive: `consultation:${parent}` })}`}
        >
          {m.clinic_source_open_parent({ reference: parent })}
        </Button>
      </div>
    {/if}
    {#if folderFields.length}
      <dl class="grid gap-2">
        {#each folderFields as field (field.label)}
          <div>
            <dt class="t-label">{field.label}</dt>
            <dd>{field.value}</dd>
          </div>
        {/each}
      </dl>
    {/if}
    {#if encounter.firstConsultation}<p>{m.clinic_source_first_consultation()}</p>{/if}
    {#if encounter.antecedents.length}
      <ArchivedAntecedents
        entries={encounter.antecedents}
        changes={encounter.antecedentChanges}
        prior={encounter.priorAntecedents}
        first={encounter.firstConsultation}
      />
    {/if}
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
      <section aria-labelledby="archived-exam-results" class="grid gap-2">
        <h3 id="archived-exam-results" class="t-title">{m.clinic_source_exam_results()}</h3>
        <ExamFields measures={encounter.measurements} readonly />
      </section>
    {/if}
    {#if Object.keys(encounter.latestMeasurements).length}
      <section aria-labelledby="latest-recorded-measurements" class="grid gap-2">
        <h3 id="latest-recorded-measurements" class="t-title">
          {m.clinic_source_latest_measurements()}
        </h3>
        <dl class="grid gap-2">
          {#each examFields as field (field)}
            {@const measurement = encounter.latestMeasurements[field]}
            {#if measurement}
              <div>
                <dt class="t-label">{m[`clinic_flow_${field}`]()}</dt>
                <dd>
                  <p class="whitespace-pre-wrap break-words">
                    {[measurement.value, measurementUnits[field]?.()].filter(Boolean).join(' ')}
                  </p>
                  <p class="t-caption">
                    {measurement.kind === 'consultation'
                      ? m.clinic_source_visit_reference({ reference: measurement.reference })
                      : m.clinic_source_control_reference({ reference: measurement.reference })}
                    {#if measurement.at}
                      · {clinicDate(measurement.at)}{/if}
                  </p>
                </dd>
              </div>
            {/if}
          {/each}
        </dl>
      </section>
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
                · {m.clinic_source_recommendation_ref({
                  reference: performed.recommendation,
                })}{/if}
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
    {#if !fields.length && !encounter.antecedents.length && !encounter.diagnoses.length && !Object.keys(encounter.measurements).length && !Object.keys(encounter.latestMeasurements).length && !encounter.recommendations.length && !encounter.performed.length}
      <EmptyState title={m.clinic_source_no_narrative()} />
    {/if}
  </Card>
{/snippet}
