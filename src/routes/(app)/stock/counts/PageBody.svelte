<script lang="ts">
  import type { PageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import * as m from '$lib/paraglide/messages';
  import { invalidate } from '$app/navigation';
  import { Button, Input, Select, DateInput, PageHeader, EmptyState } from '$lib/components/ui';
  import { FormField } from '$lib/components/ui/foundations';
  import DataTable, { type DataColumn } from '$lib/components/data-table/DataTable.svelte';
  import StockItemPicker from '$lib/components/stock/StockItemPicker.svelte';
  import { canAct } from '$lib/access/can.svelte';
  import { useActions } from '$lib/services/actions/context';
  import { formatDate } from '$lib/utils/format';
  let { data }: { data: Granted<PageData['stock']> } = $props();
  const actions = useActions();
  let editing = $state<string | null>(null);
  let name = $state('');
  let warehouse = $state('');
  let interval = $state('30');
  let due = $state('');
  let audience = $state('stock:edit');
  let picked = $state<string[]>([]);
  let picker = $state(false);
  let busy = $state(false);
  let failure = $state(false);
  type Occurrence = (typeof data.occurrences)[number];
  const columns = $derived<DataColumn<Occurrence>[]>([
    { key: 'id', label: m.count_title(), custom: true },
    { key: 'warehouse_name', label: m.stock_field_warehouse(), custom: true },
    { key: 'due_at', label: m.count_first_due(), custom: true },
    { key: 'state', label: m.stock_col_status(), custom: true },
  ]);
  function countStateLabel(o: Occurrence) {
    return o.confirmed_at
      ? m.count_confirmed()
      : new Date(o.due_at) < new Date()
        ? m.count_overdue()
        : m.count_due();
  }
  function edit(s: (typeof data.schedules)[number]) {
    editing = s.id;
    name = s.name;
    warehouse = s.warehouse_id;
    interval = String(s.interval_days);
    picked = [...s.item_ids];
    audience = s.alert_capability;
    const at = new Date(s.next_due_at);
    due = new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  async function create() {
    busy = true;
    failure = false;
    try {
      const result = await actions.runCommand('stock.count.schedule.create', async (command) => {
        const res = await fetch(
          editing ? `/api/stock/count-schedules/${editing}` : '/api/stock/count-schedules',
          {
            method: editing ? 'PUT' : 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name,
              warehouseId: warehouse,
              itemIds: picked,
              intervalDays: Number(interval),
              firstDueAt: new Date(due).toISOString(),
              alertCapability: audience,
            }),
          },
        );
        if (!res.ok) return { status: 'failed' as const };
        command.acknowledge();
        await invalidate('stock:counts');
        return { status: 'succeeded' as const, value: await res.json() };
      });
      failure = result.status !== 'succeeded';
      if (!failure) {
        name = '';
        picked = [];
        editing = null;
      }
    } catch {
      failure = true;
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head><title>{m.count_title()}</title></svelte:head>
<div class="flex flex-col flex-1 min-w-0 min-h-0">
  <PageHeader documentTitle={false} title={m.count_title()} subtitle={m.count_observation_only()} />
  <div class="flex-1 overflow-auto p-4 flex flex-col gap-4">
    {#if data.occurrences.length}
      <DataTable
        data={data.occurrences}
        {columns}
        getRowId={(r) => r.id}
        ariaLabel={m.count_title()}
        variant="plain"
      >
        {#snippet cell(row: Occurrence, col: DataColumn<Occurrence>)}
          {#if col.key === 'id'}<a href={`/stock/counts/${row.id}`}>{m.count_open()}</a>
          {:else if col.key === 'warehouse_name'}{row.warehouse_name}
          {:else if col.key === 'due_at'}<span class="tabular-nums"
              >{formatDate(row.due_at, { dateStyle: 'short', timeStyle: 'short' })}</span
            >
          {:else}{countStateLabel(row)}{/if}
        {/snippet}
      </DataTable>
    {:else}<EmptyState title={m.count_none()} description={m.count_none_hint()} />{/if}
    {#if canAct('stock', 'manage')}
      <h2 class="t-title">{m.count_schedule_title()}</h2>
      {#each data.schedules as schedule (schedule.id)}
        <Button variant="outline" onclick={() => edit(schedule)}
          >{schedule.name} · {schedule.interval_days} · {m.count_interval()}</Button
        >
      {/each}
      <form
        class="flex flex-col gap-4"
        onsubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <FormField label={m.count_schedule_name()} required
          >{#snippet children(props)}<Input {...props} bind:value={name} />{/snippet}</FormField
        >
        <Select
          label={m.stock_field_warehouse()}
          bind:value={warehouse}
          options={data.warehouses.map((w) => ({ value: w.id, label: w.name }))}
        />
        <FormField label={m.count_interval()} required
          >{#snippet children(props)}<Input
              {...props}
              inputmode="numeric"
              bind:value={interval}
            />{/snippet}</FormField
        >
        <FormField label={m.count_first_due()} required
          >{#snippet children(props)}<DateInput
              {...props}
              kind="datetime-local"
              bind:value={due}
            />{/snippet}</FormField
        >
        <Select
          label={m.count_audience()}
          bind:value={audience}
          options={[
            { value: 'stock:edit', label: m.count_edit_audience() },
            { value: 'stock:manage', label: m.count_manage_audience() },
          ]}
        />
        <Button onclick={() => (picker = true)}>{m.count_pick_items()}</Button>
        <p class="t-caption">{m.count_selected({ count: String(picked.length) })}</p>
        <Button type="submit" loading={busy} disabled={!warehouse || !due || !picked.length}
          >{editing ? m.common_save() : m.count_create_schedule()}</Button
        >
        {#if failure}<p role="alert">{m.count_error()}</p>{/if}
      </form>
      <StockItemPicker
        bind:open={picker}
        items={data.items}
        selectionMode="multiple"
        pickedIds={new Set(picked)}
        allowCreate={false}
        onPick={(i) => (picked = [...new Set([...picked, i.id])])}
        onUnpick={(i) => (picked = picked.filter((id) => id !== i.id))}
      />
    {/if}
  </div>
</div>
