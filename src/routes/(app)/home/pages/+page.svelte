<script lang="ts">
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { Button, Input, PageHeader } from '$lib/components/ui';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import type { PageSummary } from '$lib/custom-pages/document';
  import ConversionComparison from '$lib/components/custom-pages/ConversionComparison.svelte';
  import * as m from '$lib/paraglide/messages';
  import type { PageData, ActionData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();
  let creating = $state(false);
  const columns = $derived<DataColumn<PageSummary>[]>([
    { key: 'title', label: m.custom_pages_name(), custom: true, fill: true },
    { key: 'revision', label: m.custom_pages_revision(), align: 'right' },
  ]);
  const submit: SubmitFunction = ({ cancel }) => {
    if (creating) {
      cancel();
      return;
    }
    creating = true;
    return async ({ update }) => {
      try {
        await update({ reset: false });
      } finally {
        creating = false;
      }
    };
  };
</script>

{#snippet cell(row: PageSummary, column: DataColumn<PageSummary>)}
  {#if column.key === 'title'}
    <a href={'/home/pages/' + row.id} class="text-link">{row.title}</a>
  {/if}
{/snippet}

<PageShell archetype="collection" labelledBy="custom-pages-title">
  <PageHeader
    titleId="custom-pages-title"
    title={data.conversion ? m.custom_pages_conversion_title() : m.custom_pages_title()}
    subtitle={data.conversion ? m.custom_pages_conversion_hint() : m.custom_pages_subtitle()}
  />
  <PageBody>
    {#if data.conversion}
      <a href="/home/pages" class="text-link">{m.custom_pages_title()}</a>
      {#key data.conversion}
        <ConversionComparison conversion={data.conversion} />
      {/key}
    {:else}
      <a href="?conversion=preview" class="text-link">{m.custom_pages_conversion_title()}</a>
      <form method="POST" use:enhance={submit} class="create" aria-label={m.custom_pages_create()}>
        <Input
          label={m.custom_pages_name()}
          name="title"
          maxlength={80}
          required
          error={form?.invalidTitle ? m.custom_pages_invalid_title() : undefined}
        />
        <Button type="submit" variant="primary" loading={creating}>{m.custom_pages_create()}</Button
        >
      </form>
      <DataTable
        variant="plain"
        ariaLabel={m.custom_pages_title()}
        data={data.pages}
        {columns}
        {cell}
        getRowId={(row) => row.id}
      />
    {/if}
  </PageBody>
</PageShell>

<style>
  .create {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: var(--space-3);
    margin-block-end: var(--space-section);
  }
</style>
