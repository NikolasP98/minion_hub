<script lang="ts">
  import { clinicLocalIso } from '$lib/clinic/values';
  import { Button, Badge, Card } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { clinicDate } from './dates';
  import type { PageData } from './$types';
  import Command from './Command.svelte';
  import Fields from './Fields.svelte';
  import { Checkbox } from '@minion-stack/ui';

  type Selected = Extract<NonNullable<PageData['selected']>, { domain: 'clinical' }>;
  import ExamFields from './ExamFields.svelte';
  import RepeatedRecords from './RepeatedRecords.svelte';
  const antecedentGroups = ['allergies', 'nutrition', 'hospitalizations', 'substanceUse'] as const;
  const recordGroups = [...antecedentGroups, 'diagnoses'] as const;

  let {
    selected,
    actor,
    purchases,
    requestId,
    rowId,
    now,
    controlHandoff = null,
  }: {
    selected: Selected;
    actor: PageData['actor'];
    purchases: PageData['purchases'];
    requestId: string;
    rowId: string;
    now: string;
    controlHandoff?: PageData['controlHandoff'];
  } = $props();
  let step = $state(0);
  const localNow = $derived(clinicLocalIso(now).slice(0, 16));
  const visit = $derived(selected.body.consultation);
  const carried = $derived(selected.body.carriedDraft);
  const localVisit = $derived(
    visit ? clinicLocalIso(visit.at).slice(0, 16) : carried ? '' : localNow,
  );
  const args = $derived({ caseId: selected.id, revision: selected.revision, requestId, rowId });
  const mayStart = $derived(
    actor.role === 'doctor' || (actor.role === 'cosmetologist' && actor.initialCosmetology),
  );
  const suggested = $derived(
    selected.body.controls
      .filter((c) => c.status === 'scheduled')
      .map((c) => ({ value: c.id, label: clinicDate(c.scheduled) })),
  );
  const completionChoices = $derived(
    controlHandoff?.controlId
      ? suggested.filter((option) => option.value === controlHandoff.controlId)
      : suggested,
  );
  const finished = $derived([
    ...(actor.role === 'doctor' ? [{ value: 'initial', label: m.clinic_flow_consultation() }] : []),
    ...selected.body.controls
      .filter((c) => c.status === 'completed')
      .map((c) => ({ value: c.id, label: clinicDate(c.attendedAt ?? c.scheduled) })),
  ]);
  const stepNames = [
    m.clinic_flow_patient,
    m.clinic_flow_visit,
    m.clinic_flow_antecedents,
    m.clinic_flow_exam,
    m.clinic_flow_diagnosis,
    m.clinic_flow_review,
  ];
</script>

{#if !visit?.finalized && mayStart}
  <Card>
    <h2 class="t-title">{m.clinic_flow_consultation()}</h2>
    <p class="t-label" aria-live="polite">
      {step + 1} / {stepNames.length} · {stepNames[step]?.()}
    </p>
    <Command {...args} action="consultation" label={m.clinic_flow_save_draft()} submit={false}>
      <div hidden={step !== 0 && step !== 5}>
        <p>{selected.name ?? m.clinic_reception_unnamed()}</p>
      </div>
      <div hidden={step !== 1 && step !== 5} class="grid gap-2">
        <Fields
          fields={[
            { name: 'at', label: m.clinic_flow_date(), type: 'datetime-local', value: localVisit },
            {
              name: 'visitReason',
              label: m.clinic_drafts_reason(),
              value: visit?.reason ?? carried?.reason,
            },
          ]}
        />
      </div>
      <div hidden={step !== 2 && step !== 5} class="grid gap-2">
        <Fields
          fields={[
            {
              name: 'history',
              label: m.clinic_flow_antecedents(),
              type: 'long',
              value: visit?.history ?? carried?.history,
            },
          ]}
        />
        <Checkbox name="retireHistory" label={m.clinic_flow_retire_history()} />
        {#key selected.revision}
          {#each antecedentGroups as group (group)}<RepeatedRecords
              {group}
              records={visit?.repeated}
            />{/each}
        {/key}
      </div>
      <div hidden={step !== 3 && step !== 5}>
        <Fields
          fields={[
            {
              name: 'examination',
              label: m.clinic_flow_exam(),
              type: 'long',
              value: visit?.examination ?? carried?.examination,
            },
          ]}
        />
        <ExamFields measures={visit?.measures} />
      </div>
      <div hidden={step !== 4 && step !== 5} class="grid gap-2">
        <Fields
          fields={[
            {
              name: 'diagnosis',
              label: m.clinic_flow_diagnosis(),
              type: 'long',
              value: visit?.diagnosis ?? carried?.diagnosis,
            },
            {
              name: 'treatmentPlan',
              label: m.clinic_flow_plan(),
              type: 'long',
              value: visit?.treatmentPlan,
            },
          ]}
        />
        {#key selected.revision}<RepeatedRecords
            group="diagnoses"
            records={visit?.repeated}
          />{/key}
      </div>
      {#if step === 5}<p>{m.clinic_flow_review_consultation()}</p>{/if}
      <div class="flex flex-wrap gap-2">
        {#if step > 0}<Button type="button" variant="ghost" onclick={() => step--}
            >{m.clinic_flow_back()}</Button
          >{/if}
        {#if step < 5}<Button type="button" variant="secondary" onclick={() => step++}
            >{m.clinic_flow_next()}</Button
          >{/if}
        {#if step >= 1}<Button type="submit" name="finish" value="false" variant="secondary"
            >{m.clinic_flow_save_draft()}</Button
          >{/if}
        {#if step === 5}<Button type="submit" name="finish" value="true" variant="primary"
            >{m.clinic_flow_sign_visit()}</Button
          >{/if}
      </div>
    </Command>
  </Card>
{:else if visit?.finalized}
  <Card>
    <h2 class="t-title">{m.clinic_flow_consultation()}</h2>
    <Badge>{clinicDate(visit.at)}</Badge>
    {#each [visit.reason, visit.history, visit.examination, visit.diagnosis, visit.treatmentPlan] as value}
      {#if value}<p>{value}</p>{/if}
    {/each}
    <ExamFields measures={visit.measures} readonly />
    {#each recordGroups as group (group)}
      <RepeatedRecords {group} records={visit.repeated} readonly />
    {/each}
    {#each selected.body.corrections as correction}
      {@const changedGroups = recordGroups.filter(
        (group) =>
          JSON.stringify(correction.previous.repeated?.[group] ?? []) !==
          JSON.stringify(correction.next.repeated?.[group] ?? []),
      )}
      <p>{clinicDate(correction.at)} · {correction.reason}</p>
      <details>
        <summary class="t-label">{m.clinic_flow_compare_correction()}</summary>
        <dl class="grid gap-2">
          {#each [{ label: m.clinic_drafts_reason(), before: correction.previous.reason, after: correction.next.reason }, { label: m.clinic_flow_antecedents(), before: correction.previous.history, after: correction.next.history }, { label: m.clinic_flow_exam(), before: correction.previous.examination, after: correction.next.examination }, { label: m.clinic_flow_diagnosis(), before: correction.previous.diagnosis, after: correction.next.diagnosis }, { label: m.clinic_flow_plan(), before: correction.previous.treatmentPlan, after: correction.next.treatmentPlan }] as change (change.label)}
            {#if change.before !== change.after}
              <dt>{change.label}</dt>
              <dd><del>{change.before}</del> → <ins>{change.after}</ins></dd>
            {/if}
          {/each}
        </dl>
        {#each changedGroups as group (group)}
          <dl class="grid gap-2">
            <dt>{m.clinic_flow_before_correction()}</dt>
            <dd>
              {#if correction.previous.repeated?.[group]?.length}
                <RepeatedRecords {group} records={correction.previous.repeated} readonly />
              {:else}{m.clinic_flow_none()}{/if}
            </dd>
            <dt>{m.clinic_flow_after_correction()}</dt>
            <dd>
              {#if correction.next.repeated?.[group]?.length}
                <RepeatedRecords {group} records={correction.next.repeated} readonly />
              {:else}{m.clinic_flow_none()}{/if}
            </dd>
          </dl>
        {/each}
      </details>
    {/each}
  </Card>
  {#if actor.role === 'doctor'}
    <Card>
      <h2 class="t-title">{m.clinic_flow_correct()}</h2>
      <Command
        {...args}
        action="correction"
        label={m.clinic_flow_correct()}
        fields={[
          { name: 'reason', label: m.clinic_flow_change_reason(), required: true },
          { name: 'at', label: m.clinic_flow_date(), type: 'datetime-local', value: localVisit },
          { name: 'visitReason', label: m.clinic_drafts_reason(), value: visit.reason },
          {
            name: 'history',
            label: m.clinic_flow_antecedents(),
            type: 'long',
            value: visit.history,
          },
          {
            name: 'examination',
            label: m.clinic_flow_exam(),
            type: 'long',
            value: visit.examination,
          },
          {
            name: 'diagnosis',
            label: m.clinic_flow_diagnosis(),
            type: 'long',
            value: visit.diagnosis,
          },
          {
            name: 'treatmentPlan',
            label: m.clinic_flow_plan(),
            type: 'long',
            value: visit.treatmentPlan,
          },
        ]}
      >
        <Checkbox name="retireHistory" label={m.clinic_flow_retire_history()} />
        {#key selected.revision}
          {#each recordGroups as group (group)}
            <RepeatedRecords {group} records={visit.repeated} />
          {/each}
        {/key}
        <ExamFields measures={visit.measures} />
      </Command>
    </Card>
    <form method="POST" action="?/create">
      <input type="hidden" name="id" value={rowId} />
      <input type="hidden" name="domain" value="commercial" />
      <input type="hidden" name="contact" value={selected.contactId} />
      <input type="hidden" name="origin" value={selected.id} />
      <Button type="submit" variant="secondary">{m.clinic_flow_open_commercial()}</Button>
    </form>
  {/if}
  <Card>
    <h2 class="t-title">{m.clinic_flow_controls()}</h2>
    {#each selected.body.controls as control (control.id)}
      <p>
        {clinicDate(control.attendedAt ?? control.scheduled)} · {control.status}
        {control.evolution ?? ''}
      </p>
      <ExamFields measures={control.measures} readonly />
      {#each control.reschedules as change}
        <p>{clinicDate(change.previous)} → {clinicDate(change.next)} · {change.reason}</p>
      {/each}
    {/each}
    <Command
      {...args}
      action="schedule"
      label={m.clinic_flow_schedule()}
      fields={[{ name: 'at', label: m.clinic_flow_date(), type: 'datetime-local', required: true }]}
    />
  </Card>
  {#if suggested.length}
    <Card>
      <h2 class="t-title">{m.clinic_flow_reschedule()}</h2>
      <Command
        {...args}
        action="reschedule"
        label={m.clinic_flow_reschedule()}
        fields={[
          { name: 'rowId', label: m.clinic_flow_controls(), options: suggested },
          { name: 'at', label: m.clinic_flow_date(), type: 'datetime-local', required: true },
          { name: 'reason', label: m.clinic_flow_change_reason(), required: true },
        ]}
      />
    </Card>
    <Card>
      <h2 class="t-title">{m.clinic_flow_complete_control()}</h2>
      <Command
        {...args}
        action="complete"
        label={m.clinic_flow_complete_control()}
        submit={completionChoices.length > 0}
        fields={[
          { name: 'rowId', label: m.clinic_flow_controls(), options: completionChoices },
          {
            name: 'at',
            label: m.clinic_flow_date(),
            type: 'datetime-local',
            value: localNow,
            required: true,
          },
          { name: 'evolution', label: m.clinic_flow_evolution(), type: 'long', required: true },
          { name: 'examination', label: m.clinic_flow_exam(), type: 'long' },
          ...(mayStart
            ? [{ name: 'treatmentPlan', label: m.clinic_flow_plan(), type: 'long' as const }]
            : []),
        ]}
      >
        {#if controlHandoff}<input type="hidden" name="arrivalId" value={controlHandoff.id} />{/if}
        <ExamFields />
      </Command>
    </Card>
    <Card>
      <h2 class="t-title">{m.clinic_flow_close_control()}</h2>
      <Command
        {...args}
        action="disposition"
        label={m.clinic_flow_close_control()}
        fields={[
          { name: 'rowId', label: m.clinic_flow_controls(), options: suggested },
          {
            name: 'status',
            label: m.clinic_reception_status(),
            options: [
              { value: 'cancelled', label: m.clinic_flow_cancelled() },
              { value: 'no-show', label: m.clinic_flow_no_show() },
            ],
          },
          { name: 'reason', label: m.clinic_flow_change_reason(), required: true },
        ]}
      />
    </Card>
  {/if}
  {#if finished.length && purchases.length}
    <Card>
      <h2 class="t-title">{m.clinic_flow_record_procedure()}</h2>
      <Command
        {...args}
        action="procedure"
        label={m.clinic_flow_record_procedure()}
        fields={[
          { name: 'rowId', label: m.clinic_flow_controls(), options: finished },
          {
            name: 'purchase',
            label: m.clinic_flow_sale_line(),
            required: true,
            options: purchases.map((line) => ({
              value: `${line.sale_id}/${line.line_id}`,
              label: line.label,
            })),
          },
          {
            name: 'at',
            label: m.clinic_flow_procedure_time(),
            type: 'datetime-local',
            value: '',
            seconds: true,
          },
        ]}
      />
    </Card>
  {/if}
{/if}
