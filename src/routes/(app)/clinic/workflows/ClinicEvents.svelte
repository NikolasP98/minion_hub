<script lang="ts">
  import { Button, Card, DateInput } from '$lib/components/ui';
  import { FormField } from '$lib/components/ui/foundations';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import { clinicDate } from './dates';
  import * as m from '$lib/paraglide/messages';
  import type { PageData } from './$types';

  let { events, day }: { events: PageData['events']; day?: string } = $props();
  type Event = PageData['events'][number];
  const columns: DataColumn<Event>[] = [
    { key: 'at', label: m.clinic_flow_event_date(), custom: true },
    { key: 'kind', label: m.clinic_flow_workflow(), custom: true, fill: true },
    { key: 'name', label: m.clinic_flow_patient(), custom: true },
  ];
  const labels = {
    consultation: m.clinic_flow_consultation,
    scheduled: m.clinic_flow_schedule,
    completed: m.clinic_flow_event_completed,
    cancelled: m.clinic_flow_event_cancelled,
    'no-show': m.clinic_flow_event_no_show,
  };
  const title = $derived(day ? m.clinic_flow_calendar() : m.clinic_flow_timeline());
</script>

<Card class="grid gap-3">
  <h2 class="t-title">{title}</h2>
  {#if day}
    <form method="GET" class="flex flex-wrap items-end gap-2">
      <input type="hidden" name="view" value="controls" />
      <FormField label={m.clinic_flow_event_date()} required>
        {#snippet children(control)}
          <DateInput {...control} name="day" value={day} picker="calendar" />
        {/snippet}
      </FormField>
      <Button type="submit" variant="secondary">{m.clinic_flow_show_day()}</Button>
    </form>
  {/if}
  <DataTable
    ariaLabel={title}
    data={events}
    {columns}
    variant="plain"
    getRowId={(row) => `${row.caseId}:${row.eventId}:${row.kind}`}
  >
    {#snippet cell(row: Event, column: DataColumn<Event>)}
      {#if column.key === 'at'}
        {clinicDate(row.at)}
      {:else if column.key === 'kind'}
        <Button variant="ghost" href={`/clinic/workflows?case=${row.caseId}`}
          >{labels[row.kind]()}</Button
        >
      {:else}
        {row.name ?? m.clinic_reception_unnamed()}
      {/if}
    {/snippet}
  </DataTable>
</Card>
