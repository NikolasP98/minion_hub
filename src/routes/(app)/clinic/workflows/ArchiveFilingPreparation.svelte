<script lang="ts">
  import { Card } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { clinicDate } from './dates';
  import ExamFields from './ExamFields.svelte';
  import type { ActionData } from './$types';

  let { filing }: { filing: NonNullable<NonNullable<ActionData>['archiveFiling']> } = $props();
  const visit = $derived(filing.encounter);
  const notes = $derived([
    [m.clinic_source_control_reason(), visit.narrative.motivo_control],
    [m.clinic_flow_evolution(), visit.narrative.evolucion],
    [m.clinic_source_control_findings(), visit.narrative.hallazgos],
    [m.clinic_source_control_instructions(), visit.narrative.indicaciones],
    [m.clinic_source_control_suggested_date(), visit.narrative.proximo_control_sugerido],
    [m.clinic_flow_exam(), visit.examination],
    [m.clinic_source_plan_observations(), visit.planObservations],
  ]);
</script>

<Card class="grid gap-3">
  <h2 class="t-title">{m.clinic_source_filing_preparation()}</h2>
  <p>{m.clinic_source_filing_pending_signature()}</p>
  <p class="t-caption">
    {m.clinic_source_filing_receipt({ reference: filing.requestId })} · {clinicDate(
      filing.recordedAt,
    )}
  </p>
  <p class="t-caption">{m.clinic_source_snapshot({ date: clinicDate(visit.snapshotAt) })}</p>
  <p>
    {m.clinic_source_control_reference({ reference: visit.event.reference })}
    · {m.clinic_source_visit_reference({ reference: visit.event.consultation })}
    {#if visit.event.at}
      · {clinicDate(visit.event.at)}{/if}
  </p>
  <dl class="grid gap-2">
    <div>
      <dt class="t-label">{m.clinic_flow_patient()}</dt>
      <dd>{filing.patient.nombres} {filing.patient.apellidos}</dd>
      <dd>
        {filing.patient.numero_documento
          ? [filing.patient.tipo_documento, filing.patient.numero_documento]
              .filter(Boolean)
              .join(' ')
          : m.clinic_source_patient_reference({ reference: filing.patientReference })}
      </dd>
    </div>
    {#if filing.folder?.code}
      <div>
        <dt class="t-label">{m.clinic_source_folder()}</dt>
        <dd>{filing.folder.code}</dd>
      </div>
    {/if}
    {#if filing.folder?.physicalCode && filing.folder.physicalCode.toUpperCase() !== filing.folder.code?.toUpperCase()}
      <div>
        <dt class="t-label">{m.clinic_source_physical_code()}</dt>
        <dd>{filing.folder.physicalCode}</dd>
      </div>
    {/if}
    <div>
      <dt class="t-label">{m.clinic_source_recorded_practitioner()}</dt>
      <dd>{filing.practitioner.nombres} {filing.practitioner.apellidos}</dd>
      {#if filing.practitioner.colegiatura}
        <dd>{m.clinic_source_registration({ reference: filing.practitioner.colegiatura })}</dd>
      {/if}
    </div>
    {#each notes as [label, value] (label)}
      {#if value}
        <div>
          <dt class="t-label">{label}</dt>
          <dd class="whitespace-pre-wrap break-words">{value}</dd>
        </div>
      {/if}
    {/each}
  </dl>
  {#if Object.keys(visit.measurements).length}
    <h3 class="t-title">{m.clinic_source_exam_results()}</h3>
    <ExamFields measures={visit.measurements} readonly />
  {/if}
  {#if visit.recommendations.length}
    <h3 class="t-title">{m.clinic_source_recommended_treatments()}</h3>
    <ul class="grid gap-2">
      {#each visit.recommendations as entry (entry.reference)}
        <li>
          <p>
            {entry.label ?? m.clinic_source_unidentified_treatment()} · {m.clinic_source_recommendation_ref(
              { reference: entry.reference },
            )}
          </p>
          {#if entry.estado}<p>{entry.estado}</p>{/if}
          {#if entry.observacion}<p class="whitespace-pre-wrap break-words">
              {entry.observacion}
            </p>{/if}
          {#if entry.motivo_no_aceptacion}<p class="whitespace-pre-wrap break-words">
              {entry.motivo_no_aceptacion}
            </p>{/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if visit.performed.length}
    <h3 class="t-title">{m.clinic_source_performed_treatments()}</h3>
    <ul class="grid gap-2">
      {#each visit.performed as entry (entry.reference)}
        <li>
          <p>
            {entry.label ?? m.clinic_source_unidentified_treatment()} · {m.clinic_source_procedure_ref(
              { reference: entry.reference },
            )}
          </p>
          {#if entry.session}<p>{m.clinic_source_session({ number: entry.session })}</p>{/if}
          {#if entry.occurred}<p>{clinicDate(entry.occurred)}</p>{/if}
          {#if entry.observation}<p class="whitespace-pre-wrap break-words">
              {entry.observation}
            </p>{/if}
        </li>
      {/each}
    </ul>
  {/if}
</Card>
