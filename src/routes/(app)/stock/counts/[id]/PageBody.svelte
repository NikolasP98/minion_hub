<script lang="ts">
  import type { PageData } from './$types';
  import type { Granted } from '$lib/permissions';
  import * as m from '$lib/paraglide/messages';
  import { invalidate } from '$app/navigation';
  import { Button, Input, DateInput, PageHeader } from '$lib/components/ui';
  import { Checkbox } from '@minion-stack/ui';
  import { FormField } from '$lib/components/ui/foundations';
  import { canAct } from '$lib/access/can.svelte';
  import { useActions } from '$lib/services/actions/context';
  let { data }: { data: Granted<PageData['stock']> } = $props();
  const actions = useActions();
  // svelte-ignore state_referenced_locally
  let entries = $state(
    data.occurrence.lines.map((l) => ({ itemId: l.itemId, quantity: l.countedQty ?? '' })),
  );
  const initialTime = new Date();
  let observedAt = $state(
    new Date(initialTime.getTime() - initialTime.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 23),
  );
  let consent = $state(false);
  let busy = $state(false);
  let failure = $state(false);
  const confirmed = $derived(!!data.occurrence.confirmed_at);
  const editable = $derived(!confirmed && canAct('stock', 'edit'));
  async function confirm() {
    if (!consent || !editable) return;
    busy = true;
    failure = false;
    const owner = data.occurrence.id;
    try {
      const result = await actions.runCommand(
        'stock.count.observation.confirm',
        async (command) => {
          const res = await fetch(`/api/stock/counts/${owner}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              revision: data.occurrence.revision,
              entries,
              observedAt: new Date(observedAt).toISOString(),
              confirm: true,
            }),
          });
          if (!res.ok) return { status: 'failed' as const };
          command.acknowledge();
          await invalidate('stock:counts');
          return { status: 'succeeded' as const, value: await res.json() };
        },
      );
      if (data.occurrence.id === owner) failure = result.status !== 'succeeded';
    } catch {
      if (data.occurrence.id === owner) failure = true;
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head><title>{m.count_title()}</title></svelte:head>
<div class="flex flex-col flex-1 min-w-0 min-h-0">
  <PageHeader
    documentTitle={false}
    title={confirmed ? m.count_confirmed() : m.count_title()}
    subtitle={m.count_observation_only()}
  />
  <form
    class="flex-1 overflow-auto p-4 flex flex-col gap-4"
    onsubmit={(e) => {
      e.preventDefault();
      void confirm();
    }}
  >
    <p class="t-body">{m.stock_field_warehouse()}: {data.occurrence.warehouse_name}</p>
    {#each data.occurrence.lines as line, index (line.itemId)}
      <FormField
        label={`${line.name} · ${line.uom}`}
        helper={`${m.count_snapshot()}: ${line.systemQty}`}
        disabled={!editable}
        required
      >
        {#snippet children(props)}
          {#if confirmed}
            <Input {...props} inputmode="decimal" value={line.countedQty ?? ''} />
          {:else}
            <Input {...props} inputmode="decimal" bind:value={entries[index].quantity} />
          {/if}
        {/snippet}
      </FormField>
    {/each}
    {#if editable}
      <FormField label={m.count_observed_at()} required
        >{#snippet children(props)}<DateInput
            {...props}
            kind="datetime-local"
            step={0.001}
            bind:value={observedAt}
          />{/snippet}</FormField
      >
      <Checkbox label={m.count_consent()} required bind:checked={consent} />
      <Button type="submit" loading={busy} disabled={!consent || entries.some((e) => !e.quantity)}
        >{m.count_confirm()}</Button
      >
    {/if}
    {#if failure}<p role="alert">{m.count_error()}</p>{/if}
  </form>
</div>
