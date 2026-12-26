<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Badge } from '$lib/components/ui';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import { formatMoney } from '$lib/utils/format';
  import { clinicDate } from './dates';
  import * as m from '$lib/paraglide/messages';
  import type { PageData } from './$types';

  import ExamFields from './ExamFields.svelte';
  import PaperEntries from './PaperEntries.svelte';
  import RepeatedRecords from './RepeatedRecords.svelte';
  const groups = [
    'allergies',
    'nutrition',
    'hospitalizations',
    'substanceUse',
    'diagnoses',
  ] as const;

  let {
    selected,
    summary,
    printControl,
    choice = { variant: 'case', entry: 0 },
  }: {
    selected: NonNullable<PageData['selected']>;
    summary: PageData['summary'];
    printControl: Snippet;
    choice?: PageData['printChoice'];
  } = $props();
  const title = $derived(
    selected.domain === 'clinical'
      ? choice.variant === 'control'
        ? m.clinic_flow_print_control()
        : m.clinic_flow_print_clinical()
      : selected.domain === 'historical'
        ? m.clinic_flow_print_historical()
        : m.clinic_flow_print_commercial(),
  );
  const controls = $derived(
    selected.domain === 'clinical'
      ? choice.variant === 'control'
        ? selected.body.controls.slice(choice.entry, choice.entry + 1)
        : selected.body.controls
            .filter((control) => control.status === 'completed' && control.attendedAt)
            .sort((a, b) => Date.parse(a.attendedAt!) - Date.parse(b.attendedAt!))
      : [],
  );
  // TODO(handoff): Verify original filing layouts and reference placement
  // against approved source exemplars. See the clinic parity proposal.
  type Line = { id: string; label: string; qty: number; amount: string };
  const money = (cents: number) => formatMoney(cents / 100, 'PEN');
  const columns: DataColumn<Line>[] = [
    { key: 'label', label: m.clinic_flow_sale_line(), fill: true },
    { key: 'qty', label: m.clinic_flow_quantity() },
    { key: 'amount', label: m.clinic_flow_total(), align: 'right' },
  ];
</script>

<article id="clinic-workflow-document" class="ph-no-capture grid gap-3">
  <header>
    <h2 class="t-heading">{title}</h2>
    <p>
      {selected.name ?? m.clinic_reception_unnamed()} · {m.clinic_flow_revision({
        revision: String(selected.revision),
      })}
    </p>
    <Badge>{m.clinic_flow_internal_document()}</Badge>
    <div class="clinic-print-control">
      {@render printControl()}
    </div>
  </header>
  {#if selected.domain === 'clinical' && selected.body.consultation}
    {@const visit = selected.body.consultation}
    {#if choice.variant === 'case'}
      <h3 class="t-title">{m.clinic_flow_consultation()} · {clinicDate(visit.at)}</h3>
      <dl>
        <dt>{m.clinic_drafts_reason()}</dt>
        <dd>{visit.reason}</dd>
        <dt>{m.clinic_flow_antecedents()}</dt>
        <dd>{visit.history}</dd>
        <dt>{m.clinic_flow_exam()}</dt>
        <dd>{visit.examination}</dd>
        <dt>{m.clinic_flow_diagnosis()}</dt>
        <dd>{visit.diagnosis}</dd>
        <dt>{m.clinic_flow_plan()}</dt>
        <dd>{visit.treatmentPlan}</dd>
      </dl>
      <ExamFields measures={visit.measures} readonly />
      {#each groups as group (group)}
        <RepeatedRecords {group} records={visit.repeated} readonly />
      {/each}
      {#each selected.body.initialProcedures as procedure}<p>
          {m.clinic_flow_record_procedure()} · {clinicDate(procedure.at)} · {procedure.reference}
        </p>{/each}
    {/if}
    {#each controls as control (control.id)}
      <h3 class="t-title">
        {m.clinic_flow_controls()} · {clinicDate(control.attendedAt ?? control.scheduled)} · {control.status}
      </h3>
      <p>{control.evolution ?? ''} {control.examination ?? ''} {control.treatmentPlan ?? ''}</p>
      <ExamFields measures={control.measures} readonly />
      {#each control.reschedules as change}<p>
          {clinicDate(change.previous)} → {clinicDate(change.next)} · {change.reason}
        </p>{/each}
      {#each control.procedures as procedure}<p>
          {m.clinic_flow_record_procedure()} · {clinicDate(procedure.at)} · {procedure.reference}
        </p>{/each}
    {/each}
    {#if choice.variant === 'case'}{#each selected.body.corrections as correction}<p>
          {m.clinic_flow_correct()} · {clinicDate(correction.at)} · {correction.reason}
        </p>{/each}{/if}
  {:else if selected.domain === 'historical' && selected.body.record}
    {@const record = selected.body.record}
    <p>{m.clinic_flow_paper_ref()}: {record.reference}</p>
    <p>
      {m.clinic_flow_paper_date()}: {record.occurredOn}
      {record.occurredAt ? `· ${clinicDate(record.occurredAt)}` : ''}
    </p>
    <p>{record.summary}</p>
    {#if record.documentType}<p>{m.clinic_flow_paper_type()} · {record.documentType}</p>{/if}
    {#if record.folderReference}<p>
        {m.clinic_flow_paper_folder()} · {record.folderReference}
      </p>{/if}
    {#if record.entries.length}<PaperEntries entries={record.entries} readonly />{/if}
    <ExamFields measures={record.measures} readonly />
    <p>{m.clinic_flow_stated()} · {money(record.stated)}</p>
    <p>
      {m.clinic_flow_computed()} · {record.computedEvidence
        ? money(record.computed)
        : m.clinic_flow_paper_no_breakdown()}
    </p>
    <p>{m.clinic_flow_reconcile()} · {selected.body.reconciliation || m.clinic_flow_none()}</p>
    {#each selected.body.corrections as correction}<p>
        {m.clinic_flow_correct()} · {correction.reason}
      </p>{/each}
  {:else if selected.domain === 'commercial' && summary}
    {@const labels = new Map(selected.body.lines.map((line) => [line.id, line.label]))}
    {@const allocations = new Map(
      selected.body.payments.flatMap((payment) =>
        payment.allocations.map((part) => [part.id, part.line] as const),
      ),
    )}
    {#if choice.variant === 'case'}
      <DataTable
        ariaLabel={title}
        variant="plain"
        data={selected.body.lines.map((line) => ({
          id: line.id,
          qty: line.qty,
          label: line.label,
          amount: line.active
            ? money(summary.lines.find((row) => row.id === line.id)?.total ?? 0)
            : m.clinic_flow_voided(),
        }))}
        {columns}
        getRowId={(line) => line.id}
      />
      <p>
        {m.clinic_flow_total()}: {money(summary.total)} · {m.clinic_flow_paid()}: {money(
          summary.paid,
        )} · {m.clinic_flow_balance()}: {money(summary.open)}
      </p>
    {/if}
    {#each choice.variant === 'case' ? selected.body.payments : choice.variant === 'payment' ? selected.body.payments.slice(choice.entry, choice.entry + 1) : [] as payment (payment.id)}
      <p>{clinicDate(payment.at)} · {payment.method} · {money(payment.received)}</p>
      {#each payment.allocations as part (part.id)}<p>
          {m.clinic_flow_sale_line()}
          {labels.get(part.line) ?? part.line} · {money(part.amount)}
        </p>{/each}
    {/each}
    {#each choice.variant === 'case' ? selected.body.movements : choice.variant === 'movement' ? selected.body.movements.slice(choice.entry, choice.entry + 1) : [] as movement}
      <p>
        {clinicDate(movement.at)} · {movement.mode === 'refund'
          ? m.clinic_flow_refund()
          : m.clinic_flow_reverse()} · {movement.reason}
      </p>
      {#if movement.method}<p>{m.pos_clinic_allocation_method()} · {movement.method}</p>{/if}
      {#each movement.allocations as part (part.allocation)}
        {@const line = allocations.get(part.allocation) ?? part.allocation}
        <p>{labels.get(line) ?? line} · {money(part.amount)}</p>
      {/each}
    {/each}
    {#if choice.variant === 'case'}
      {#each selected.body.closedLines as line}<p>
          {m.clinic_flow_voided()} · {labels.get(line.id) ?? line.id} · {line.reason}
        </p>{/each}
      {#each selected.body.followUps as followUp}<p>
          {m.clinic_flow_follow_up()} · {clinicDate(followUp.at)} · {followUp.status} · {followUp.result}
        </p>{/each}
    {/if}
  {/if}
</article>

<style>
  @media print {
    :global(
      body:has(#clinic-workflow-document)
        *:not(:has(#clinic-workflow-document)):not(#clinic-workflow-document):not(
          #clinic-workflow-document *
        )
    ) {
      display: none !important;
    }
    :global(body:has(#clinic-workflow-document) *:has(#clinic-workflow-document)) {
      display: block !important;
      overflow: visible !important;
      height: auto !important;
    }
    .clinic-print-control {
      display: none;
    }
  }
</style>
