<script lang="ts">
  import { Button, Badge } from '$lib/components/ui';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import { formatMoney } from '$lib/utils/format';
  import { clinicDate } from './dates';
  import * as m from '$lib/paraglide/messages';
  import type { PageData } from './$types';

  import ExamFields from './ExamFields.svelte';

  let {
    selected,
    summary,
  }: { selected: NonNullable<PageData['selected']>; summary: PageData['summary'] } = $props();
  const title = $derived(
    selected.domain === 'clinical'
      ? m.clinic_flow_print_clinical()
      : selected.domain === 'historical'
        ? m.clinic_flow_print_historical()
        : m.clinic_flow_print_commercial(),
  );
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
      <Button type="button" variant="secondary" onclick={() => window.print()}
        >{m.clinic_flow_print()}</Button
      >
    </div>
  </header>
  {#if selected.domain === 'clinical' && selected.body.consultation}
    {@const visit = selected.body.consultation}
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
    {#each selected.body.initialProcedures as procedure}<p>
        {m.clinic_flow_record_procedure()} · {clinicDate(procedure.at)} · {procedure.reference}
      </p>{/each}
    {#each selected.body.controls as control (control.id)}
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
    {#each selected.body.corrections as correction}<p>
        {m.clinic_flow_correct()} · {clinicDate(correction.at)} · {correction.reason}
      </p>{/each}
  {:else if selected.domain === 'historical' && selected.body.record}
    {@const record = selected.body.record}
    <p>{m.clinic_flow_paper_ref()}: {record.reference}</p>
    <p>
      {m.clinic_flow_paper_date()}: {record.occurredOn}
      {record.occurredAt ? `· ${clinicDate(record.occurredAt)}` : ''}
    </p>
    <p>{record.summary}</p>
    <ExamFields measures={record.measures} readonly />
    <p>{m.clinic_flow_stated()} · {money(record.stated)}</p>
    <p>{m.clinic_flow_computed()} · {money(record.computed)}</p>
    <p>{m.clinic_flow_reconcile()} · {selected.body.reconciliation || m.clinic_flow_none()}</p>
    {#each selected.body.corrections as correction}<p>
        {m.clinic_flow_correct()} · {correction.reason}
      </p>{/each}
  {:else if selected.domain === 'commercial' && summary}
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
    {#each selected.body.payments as payment (payment.id)}
      <p>{clinicDate(payment.at)} · {payment.method} · {money(payment.received)}</p>
      {#each payment.allocations as part (part.id)}<p>
          {m.clinic_flow_sale_line()}
          {part.line} · {money(part.amount)}
        </p>{/each}
    {/each}
    {#each selected.body.movements as movement}
      <p>
        {clinicDate(movement.at)} · {movement.mode === 'refund'
          ? m.clinic_flow_refund()
          : m.clinic_flow_reverse()} · {movement.reason}
      </p>
      {#each movement.allocations as part}<p>{part.allocation} · {money(part.amount)}</p>{/each}
    {/each}
    {#each selected.body.closedLines as line}<p>
        {m.clinic_flow_voided()} · {line.id} · {line.reason}
      </p>{/each}
    {#each selected.body.followUps as followUp}<p>
        {m.clinic_flow_follow_up()} · {clinicDate(followUp.at)} · {followUp.status} · {followUp.result}
      </p>{/each}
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
