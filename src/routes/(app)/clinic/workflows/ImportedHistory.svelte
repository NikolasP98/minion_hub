<script lang="ts">
  import { Button, Card } from '$lib/components/ui';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import * as m from '$lib/paraglide/messages';
  import { clinicDate } from './dates';
  import type { PageData } from './$types';

  let { history, caseId }: { history: NonNullable<PageData['importedHistory']>; caseId: string } =
    $props();
  type Row = (typeof history.events)[number];
  const columns: DataColumn<Row>[] = [
    { key: 'kind', label: m.clinic_flow_workflow(), custom: true },
    { key: 'reference', label: m.clinic_source_reference(), fill: true, custom: true },
    { key: 'at', label: m.clinic_flow_event_date(), custom: true },
    { key: 'status', label: m.clinic_reception_status(), custom: true },
  ];
  function sourceDate(value: string | null) {
    if (!value) return m.clinic_flow_none();
    return /(?:Z|[+-]\d\d:\d\d)$/i.test(value) && !Number.isNaN(Date.parse(value))
      ? clinicDate(value)
      : value;
  }
</script>

<Card class="grid gap-3">
  <h2 class="t-title">{m.clinic_imported_history()}</h2>
  <p class="t-caption">{m.clinic_source_snapshot({ date: sourceDate(history.snapshotAt) })}</p>
  {#if history.folder}
    <dl class="grid gap-2">
      {#each [{ label: m.clinic_source_folder(), value: history.folder.code }, { label: m.clinic_source_physical_code(), value: history.folder.physicalCode }, { label: m.clinic_source_storage_location(), value: history.folder.location }] as field (field.label)}
        {#if field.value}<dt>{field.label}</dt>
          <dd>{field.value}</dd>{/if}
      {/each}
    </dl>
  {/if}
  <DataTable
    ariaLabel={m.clinic_imported_history()}
    data={history.events}
    {columns}
    variant="plain"
    getRowId={(row) => `${row.kind}:${row.reference}`}
  >
    {#snippet cell(row: Row, column: DataColumn<Row>)}
      {#if column.key === 'kind'}
        {row.kind === 'consultation' ? m.clinic_flow_consultation() : m.clinic_flow_controls()}
        {#if row.kind === 'control'}
          · {m.clinic_source_visit_reference({ reference: row.consultation })}{/if}
      {:else if column.key === 'reference'}
        {#if history.canOpenDetail}
          <Button
            variant="ghost"
            size="sm"
            data-sveltekit-preload-data="off"
            data-sveltekit-reload="true"
            aria-label={m.clinic_source_open_entry({ reference: row.reference })}
            href={`/clinic/workflows?${new URLSearchParams({ case: caseId, archive: `${row.kind}:${row.reference}` })}`}
            >{row.reference}</Button
          >
        {:else}
          {row.reference}
        {/if}
      {:else if column.key === 'at'}
        {sourceDate(row.at)}
      {:else if column.key === 'status'}
        {row.status ?? m.clinic_flow_none()}
      {/if}
    {/snippet}
  </DataTable>
  {#if history.truncated}<p>{m.clinic_source_history_limit()}</p>{/if}
</Card>
