<script lang="ts">
  import { Button } from '$lib/components/ui';
  import ConsumptionConfirmDialog from '$lib/components/scheduling/ConsumptionConfirmDialog.svelte';
  import StockCheckpointHistory from '$lib/components/stock/StockCheckpointHistory.svelte';

  let { enabled, movement = false }: { enabled: boolean; movement?: boolean } = $props();
  const booking = '10000000-0000-4000-8000-000000000001';
  const item = '20000000-0000-4000-8000-000000000001';
  const syringe = '20000000-0000-4000-8000-000000000002';
  const checkpoint = {
    countId: '30000000-0000-4000-8000-000000000001',
    humanId: 'CNT-2026-00001',
    countedAt: '2026-11-18T21:00:00.000Z',
    timeZone: 'America/Lima',
  };
  let open = $state(false);
  let result = $state('');
  const fetcher: typeof fetch = async (url, request) => {
    if (!String(url).endsWith('/complete')) throw new Error('unexpected fixture request');
    if (request?.method === 'POST') {
      result = String(request.body ?? '');
      return Response.json({ ok: true, entryId: 'STE-EXAMPLE', stockWarning: null });
    }
    const row = (itemId: string, itemName: string, qtyConsumption: number) => ({
      itemId,
      itemName,
      uom: 'unit',
      consumptionUom: null,
      unitsPerStockUom: null,
      subunitsPerStockUom: null,
      diagramEnabled: false,
      qtyConsumption,
    });
    return Response.json({
      completionRevision: 'c1.fixture',
      issuedAtSale: null,
      accruals: [row(item, 'Dysport', 6), row(syringe, 'Syringe', 1)],
      defaults: [],
      ...(enabled ? { checkpoints: { [item]: checkpoint } } : {}),
    });
  };
</script>

<main class="fixture">
  {#if movement}
    <h1 class="t-heading">Stock movement · STE-2026-00731</h1>
    <p class="t-body">Issue · Dysport and syringe</p>
    <StockCheckpointHistory
      history={enabled
        ? {
            timeZone: checkpoint.timeZone,
            skips: [
              {
                id: 1,
                countedAt: checkpoint.countedAt,
                humanId: checkpoint.humanId,
                item: 'Dysport',
                warehouse: 'Almacén Principal',
                qtyDelta: '-6',
                phase: 'submit',
              },
            ],
          }
        : null}
    />
  {:else}
    <h1 class="t-heading">Appointment · Nov 14</h1>
    <div><Button onclick={() => (open = true)}>Review consumption</Button></div>
    {#if result}<output aria-label="Completion payload">{result}</output>{/if}
    <ConsumptionConfirmDialog
      bookingId={open ? booking : null}
      {fetcher}
      onclose={() => (open = false)}
      oncompleted={() => {}}
    />
  {/if}
</main>

<style>
  .fixture {
    display: grid;
    gap: var(--space-4);
    padding: var(--space-page-gutter);
  }
</style>
