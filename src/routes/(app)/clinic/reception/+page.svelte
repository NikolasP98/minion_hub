<script lang="ts">
  import { enhance } from '$app/forms';
  import { Badge, Button, Input, PageHeader, Select } from '$lib/components/ui';
  import { FormField, PageBody, PageShell } from '$lib/components/ui/foundations';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import { formatDate } from '$lib/utils/format';
  import * as m from '$lib/paraglide/messages';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: Pick<PageData, 'arrivals' | 'maySearchDocument'>; form: ActionData } =
    $props();
  type Arrival = PageData['arrivals'][number];
  const columns: DataColumn<Arrival>[] = [
    { key: 'name', label: m.clinic_reception_patient(), fill: true },
    { key: 'arrivedAt', label: m.clinic_reception_arrived(), custom: true },
    { key: 'visitKind', label: m.clinic_reception_visit_kind(), custom: true },
    { key: 'status', label: m.clinic_reception_status(), custom: true },
  ];
  const statusText = {
    waiting: m.clinic_reception_waiting,
    attended: m.clinic_reception_attended,
    withdrawn: m.clinic_reception_withdrawn,
  };
</script>

<PageShell archetype="collection" scroll="region" class="ph-no-capture">
  <PageHeader title={m.clinic_reception_title()} />
  <PageBody>
    <form method="POST" action="?/search" use:enhance class="flex flex-wrap items-end gap-2">
      {#if data.maySearchDocument}
        <FormField label={m.clinic_reception_search_by()}>
          {#snippet children(control)}
            <Select
              {...control}
              name="mode"
              value="name"
              options={[
                { value: 'name', label: m.clinic_reception_patient() },
                { value: 'document', label: m.clinic_reception_document() },
              ]}
            />
          {/snippet}
        </FormField>
      {/if}
      <FormField label={m.clinic_reception_find()}>
        {#snippet children(control)}
          <Input
            {...control}
            name="query"
            minlength={2}
            maxlength={100}
            autocomplete="off"
            required
          />
        {/snippet}
      </FormField>
      <Button type="submit" variant="primary">{m.clinic_reception_search()}</Button>
    </form>
    {#if form?.invalid}<p role="alert">{m.clinic_reception_failed()}</p>{/if}
    {#if form?.saved}<p role="status">{m.clinic_reception_saved()}</p>{/if}
    {#if form?.matches}
      {#if form.matches.length}
        <ul aria-label={m.clinic_reception_find()}>
          {#each form.matches as contact (contact.id)}
            <li>
              <form
                method="POST"
                action="?/arrive"
                use:enhance
                class="flex items-center justify-between gap-2"
              >
                <input type="hidden" name="id" value={contact.requestId} />
                <input type="hidden" name="contactId" value={contact.id} />
                <span>{contact.name ?? m.clinic_reception_unnamed()}</span>
                <FormField label={m.clinic_reception_visit_kind()}>
                  {#snippet children(control)}
                    <Select
                      {...control}
                      name="visitKind"
                      required
                      options={[
                        { value: '', label: m.clinic_reception_choose_kind(), disabled: true },
                        { value: 'consultation', label: m.clinic_flow_consultation() },
                        { value: 'control', label: m.clinic_flow_control_visit() },
                      ]}
                    />
                  {/snippet}
                </FormField>
                <Button type="submit" variant="secondary">{m.clinic_reception_register()}</Button>
              </form>
            </li>
          {/each}
        </ul>
      {:else}<p role="status">{m.clinic_reception_no_matches()}</p>{/if}
    {/if}
    <DataTable
      ariaLabel={m.clinic_reception_today()}
      data={data.arrivals}
      {columns}
      variant="plain"
      getRowId={(row) => row.id}
    >
      {#snippet cell(row: Arrival, column: DataColumn<Arrival>)}
        {#if column.key === 'arrivedAt'}
          {formatDate(row.arrivedAt, {
            hour: '2-digit',
            minute: '2-digit',
            timeZone: 'America/Lima',
          })}
        {:else if column.key === 'visitKind'}
          {row.visitKind === 'consultation'
            ? m.clinic_flow_consultation()
            : row.visitKind === 'control'
              ? m.clinic_flow_control_visit()
              : '—'}
        {:else if column.key === 'status'}
          <Badge size="sm">{statusText[row.status]()}</Badge>
          {#if row.status === 'waiting'}
            <form method="POST" action="?/close" use:enhance class="flex flex-wrap gap-2">
              <input type="hidden" name="id" value={row.id} />
              {#if row.visitKind === null}<Button
                  type="submit"
                  variant="ghost"
                  name="status"
                  value="attended">{m.clinic_reception_mark_attended()}</Button
                >{/if}
              <Button type="submit" variant="ghost" name="status" value="withdrawn"
                >{m.clinic_reception_mark_withdrawn()}</Button
              >
            </form>
          {/if}
        {/if}
      {/snippet}
    </DataTable>
  </PageBody>
</PageShell>
