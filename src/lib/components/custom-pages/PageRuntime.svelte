<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { Button, EmptyState, Spinner } from '$lib/components/ui';
  import { Select } from '@minion-stack/ui';
  import TableBlock from '$lib/components/sandbox/blocks/TableBlock.svelte';
  import { CustomPageClientError, sendPageCommand } from '$lib/custom-pages/client';
  import {
    filterRows,
    type CustomPageDocument,
    type PageCommand,
    type PageTable,
    type RowResult,
  } from '$lib/custom-pages/document';
  import * as m from '$lib/paraglide/messages';

  interface Props {
    id: string;
    revision: number;
    document: CustomPageDocument;
    preview?: boolean;
    commandEndpoint?: string;
  }
  let { id, revision, document: definition, preview = false, commandEndpoint }: Props = $props();
  let values = $state<Record<string, string | undefined>>({});
  const rows = new SvelteMap<string, RowResult>();
  const pending = new SvelteMap<string, AbortController>();
  const failures = new SvelteMap<string, string>();
  let announcement = $state('');

  function exampleFor(table: PageTable): RowResult {
    const filter = table.filter;
    const source = definition.components.find((c) => c.id === filter?.componentId);
    const options = source?.kind === 'select' ? source.options.slice(0, 3) : [null];
    return {
      columns: table.columns.map((name) => ({ name, type: 'text' })),
      rows: options.map((value, index) =>
        Object.fromEntries(
          table.columns.map((column) => [
            column,
            column === filter?.column ? value : m.custom_pages_sample({ index: index + 1 }),
          ]),
        ),
      ),
      limited: false,
    };
  }

  async function read(tableId: string, command: PageCommand, focusFrom?: EventTarget | null) {
    if (preview || pending.has(tableId)) return;
    const ac = new AbortController();
    const expectedPage = id;
    pending.set(tableId, ac);
    failures.delete(tableId);
    try {
      const result = await sendPageCommand(expectedPage, command, ac.signal, commandEndpoint);
      if (ac.signal.aborted || expectedPage !== id || command.revision !== revision) return;
      if (result.kind !== 'rows' || result.componentId !== tableId) throw new Error();
      rows.set(tableId, result.value);
      if (command.kind === 'invoke') announcement = m.custom_pages_refreshed();
    } catch (e) {
      if (ac.signal.aborted) return;
      if (
        e instanceof CustomPageClientError &&
        (e.status === 401 ||
          e.status === 403 ||
          ['dataset_forbidden', 'forbidden', 'not_found', 'revision_conflict'].includes(e.code))
      )
        rows.delete(tableId);
      failures.set(
        tableId,
        e instanceof CustomPageClientError && e.code === 'dataset_forbidden'
          ? m.custom_pages_dataset_forbidden()
          : m.custom_pages_read_failed(),
      );
    } finally {
      if (pending.get(tableId) === ac) pending.delete(tableId);
      if (!ac.signal.aborted && focusFrom instanceof HTMLElement) {
        await tick();
        if (focusFrom.isConnected && document.activeElement === document.body) focusFrom.focus();
      }
    }
  }

  function load(tableId: string) {
    return read(tableId, { kind: 'load', componentId: tableId, revision });
  }

  onMount(() => {
    if (preview) return;
    const refresh = () => {
      for (const component of definition.components) {
        if (component.kind === 'table') void load(component.id);
      }
    };
    refresh();
    if (commandEndpoint) window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      for (const request of pending.values()) request.abort();
    };
  });
</script>

<div class="runtime">
  <div class="controls">
    {#each definition.components as component (component.id)}
      {#if component.kind === 'select'}
        <div data-page-component={component.id}>
          <Select
            label={component.label}
            value={values[component.id] ?? ''}
            options={[
              { value: '', label: m.custom_pages_all() },
              ...component.options.map((label) => ({ label, value: label })),
            ]}
            onchange={(event) => {
              if (event.currentTarget instanceof HTMLSelectElement)
                values = { ...values, [component.id]: event.currentTarget.value };
            }}
          />
        </div>
      {:else if component.kind === 'button'}
        {@const target = definition.actions.find(
          (action) => action.id === component.actionId,
        )?.tableId}
        {#if target}
          <Button
            data-page-component={component.id}
            disabled={preview}
            loading={pending.has(target)}
            onclick={(event) => {
              if (event.isTrusted)
                void read(
                  target,
                  { kind: 'invoke', actionId: component.actionId, revision },
                  event.currentTarget,
                );
            }}>{component.label}</Button
          >
        {/if}
      {/if}
    {/each}
  </div>
  {#each definition.components as component (component.id)}
    {#if component.kind === 'table'}
      {@const result = preview ? exampleFor(component) : rows.get(component.id)}
      {@const failure = failures.get(component.id)}
      <section
        class="table-card"
        data-page-component={component.id}
        aria-label={component.label}
        aria-busy={pending.has(component.id)}
      >
        <h2 class="t-title">{component.label}</h2>
        {#if pending.has(component.id)}
          <p class="inline-status t-caption" role="status">
            <Spinner size="xs" />{m.custom_pages_loading()}
          </p>
        {/if}
        {#if failure}
          <p class="failure t-body" role="status">{failure}</p>
          {#if !result}
            <Button size="sm" onclick={() => void load(component.id)}
              >{m.custom_pages_retry()}</Button
            >
          {/if}
        {/if}
        {#if result}
          {@const filtered = filterRows(component, result.rows, values)}
          <TableBlock
            spec={{
              v: 1,
              type: 'table',
              source: { dataset: component.dataset, select: component.columns, limit: 200 },
            }}
            title={component.label}
            rows={{ ...result, rows: filtered }}
          />
          <p class="t-caption" role="status">
            {m.custom_pages_count({ shown: filtered.length, loaded: result.rows.length })}
          </p>
          {#if result.limited}<p class="t-caption">{m.custom_pages_limited()}</p>{/if}
        {:else if !failure && !pending.has(component.id)}
          <EmptyState title={m.custom_pages_no_rows()} />
        {/if}
      </section>
    {/if}
  {/each}
  <span class="sr-only" role="status">{announcement}</span>
</div>

<style>
  .runtime {
    display: grid;
    gap: var(--space-section);
    min-width: 0;
  }
  .controls {
    display: flex;
    align-items: end;
    flex-wrap: wrap;
    gap: var(--space-3);
  }
  .controls:empty {
    display: none;
  }
  .table-card {
    display: grid;
    gap: var(--space-2);
    min-width: 0;
    padding: var(--space-card);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-lg);
    background: var(--color-surface-1);
  }
  .inline-status {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .failure {
    color: var(--color-danger-fg);
  }
</style>
