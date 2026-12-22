<script lang="ts">
  import { Badge, Button, PageHeader } from '$lib/components/ui';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import { formatDate } from '$lib/utils/format';
  import * as m from '$lib/paraglide/messages';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  type Draft = PageData['drafts'][number];
  const columns: DataColumn<Draft>[] = [
    { key: 'reason', label: m.clinic_drafts_reason(), fill: true },
    { key: 'snapshotAt', label: m.clinic_drafts_snapshot(), custom: true },
    { key: 'matchedPatient', label: m.clinic_drafts_patient_link(), custom: true },
    { key: 'version', label: m.clinic_drafts_version() },
    { key: 'diagnoses', label: m.clinic_drafts_diagnoses() },
  ];
</script>

<PageShell archetype="collection" scroll="region" class="ph-no-capture">
  <PageHeader title={m.clinic_drafts_title()} subtitle={m.clinic_drafts_description()} />
  <PageBody>
    <DataTable
      ariaLabel={m.clinic_drafts_title()}
      data={data.drafts}
      {columns}
      variant="plain"
      getRowId={(row) => row.id}
    >
      {#snippet cell(row: Draft, column: DataColumn<Draft>)}
        {#if column.key === 'snapshotAt'}
          {formatDate(row.snapshotAt, { dateStyle: 'medium', timeZone: 'America/Lima' })}
        {:else if column.key === 'matchedPatient'}
          <Badge size="sm"
            >{row.matchedPatient ? m.clinic_drafts_matched() : m.clinic_drafts_unlinked()}</Badge
          >
          {#if row.canResume}
            <form method="POST" action="?/resume">
              <input type="hidden" name="draftRef" value={row.draftRef} />
              <input
                type="hidden"
                name="snapshotAt"
                value={new Date(row.snapshotAt).toISOString()}
              />
              <Button type="submit" variant="secondary">{m.clinic_flow_resume_draft()}</Button>
            </form>
          {/if}
        {/if}
      {/snippet}
    </DataTable>
  </PageBody>
</PageShell>
