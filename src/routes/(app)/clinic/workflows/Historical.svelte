<script lang="ts">
  import { centsInputValue, clinicLocalIso } from '$lib/clinic/values';
  import { Button, Card } from '$lib/components/ui';
  import { formatMoney } from '$lib/utils/format';
  import * as m from '$lib/paraglide/messages';
  import type { PageData } from './$types';
  import Command from './Command.svelte';
  import PaperEntries from './PaperEntries.svelte';

  type Selected = Extract<NonNullable<PageData['selected']>, { domain: 'historical' }>;
  import ExamFields from './ExamFields.svelte';

  let {
    selected,
    actor,
    requestId,
    rowId,
  }: { selected: Selected; actor: PageData['actor']; requestId: string; rowId: string } = $props();
  const record = $derived(selected.body.record);
  const role = $derived(actor.role);
  const isAuthor = $derived(selected.creator === actor.profile);
  const mayCorrect = $derived(role === 'doctor' || (role === 'digitizer' && isAuthor));
  let correcting = $state(false);
  const args = $derived({ caseId: selected.id, revision: selected.revision, requestId, rowId });
  const localAt = $derived(
    record?.occurredAt ? clinicLocalIso(record.occurredAt).slice(0, 16) : '',
  );
</script>

{#if record?.submit}
  <Card>
    <h2 class="t-title">{m.clinic_flow_transcription()}</h2>
    <p>
      {record.reference} · {record.occurredOn}
      {record.occurredAt ? `· ${localAt.slice(11)}` : ''}
    </p>
    <p>{record.summary}</p>
    {#if record.entries.length}<PaperEntries entries={record.entries} readonly />{/if}
    <ExamFields measures={record.measures} readonly />
    <p>{m.clinic_flow_stated()}: {formatMoney(record.stated / 100, 'PEN')}</p>
    <p>
      {m.clinic_flow_computed()}: {record.computedEvidence
        ? formatMoney(record.computed / 100, 'PEN')
        : m.clinic_flow_paper_no_breakdown()}
    </p>
    {#each selected.body.corrections as correction}<p>
        {m.clinic_flow_correct()} · {correction.reason}
      </p>{/each}
    {#if selected.body.reconciliation}<p>{selected.body.reconciliation}</p>{/if}
  </Card>
  {#if !selected.body.reconciliation && actor.reconcilePaper && record.computedEvidence}
    <Card
      ><Command
        {...args}
        action="reconcile"
        label={m.clinic_flow_reconcile()}
        fields={[
          { name: 'reason', label: m.clinic_flow_change_reason(), type: 'long', required: true },
        ]}
      /></Card
    >
  {/if}
  {#if mayCorrect}
    <Button
      type="button"
      variant="secondary"
      aria-expanded={correcting}
      onclick={() => (correcting = !correcting)}>{m.clinic_flow_correct()}</Button
    >
  {/if}
{/if}

{#if (record?.submit && mayCorrect && correcting) || (!record?.submit && role === 'digitizer' && isAuthor)}
  <Card>
    <h2 class="t-title">{m.clinic_flow_transcription()}</h2>
    <Command
      {...args}
      action={record?.submit ? 'correct-paper' : 'transcribe'}
      label={m.clinic_flow_save_draft()}
      submit={false}
      fields={[
        ...(record?.submit
          ? [{ name: 'reason', label: m.clinic_flow_change_reason(), required: true }]
          : []),
        {
          name: 'reference',
          label: m.clinic_flow_paper_ref(),
          value: record?.reference,
          required: true,
        },
        {
          name: 'occurredOn',
          label: m.clinic_flow_paper_date(),
          type: 'date',
          value: record?.occurredOn,
          required: true,
        },
        {
          name: 'occurredAt',
          label: m.clinic_flow_paper_time(),
          type: 'datetime-local',
          value: localAt,
        },
        {
          name: 'summary',
          label: m.clinic_flow_paper_summary(),
          type: 'long',
          value: record?.summary,
          required: true,
        },
        {
          name: 'stated',
          label: m.clinic_flow_stated(),
          value: record ? centsInputValue(record.stated) : '0.00',
          required: true,
        },
        { name: 'documentType', label: m.clinic_flow_paper_type(), value: record?.documentType },
        {
          name: 'folderReference',
          label: m.clinic_flow_paper_folder(),
          value: record?.folderReference,
        },
      ]}
    >
      <ExamFields measures={record?.measures} />
      <PaperEntries entries={record?.entries} />
      <div class="flex flex-wrap gap-2">
        {#if record?.submit}
          <Button type="submit" variant="primary">{m.clinic_flow_correct()}</Button>
        {:else}
          <Button type="submit" name="finish" value="false" variant="secondary"
            >{m.clinic_flow_save_draft()}</Button
          >
          <Button type="submit" name="finish" value="true" variant="primary"
            >{m.clinic_flow_submit_paper()}</Button
          >
        {/if}
      </div>
    </Command>
  </Card>
{/if}
