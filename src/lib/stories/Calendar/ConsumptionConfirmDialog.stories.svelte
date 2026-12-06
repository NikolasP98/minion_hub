<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { fn } from 'storybook/test';
  import ConsumptionConfirmDialog from '$lib/components/scheduling/ConsumptionConfirmDialog.svelte';

  // The dialog reads `/api/stock/accruals` and `/api/stock/consumption` itself.
  // Storybook serves no API, so each story answers those two reads (and the
  // completion POST) with a fixed body for as long as it is shown.
  type Answer = { accruals: unknown[]; issuedAtSale?: unknown };
  function serve(accruals: Answer, consumption: unknown[]) {
    return () => {
      const real = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') return Response.json({ ok: true, stockWarning: null });
        if (url.startsWith('/api/stock/accruals')) return Response.json(accruals);
        if (url.startsWith('/api/stock/consumption')) return Response.json(consumption);
        return real(input, init);
      };
      return () => {
        globalThis.fetch = real;
      };
    };
  }

  const recipe = [
    { itemId: 'i-tox', itemName: 'Toxina botulínica', uom: 'U', qtyPerUnit: 50 },
    { itemId: 'i-jer', itemName: 'Jeringa 1 ml', uom: 'und', qtyPerUnit: 2 },
  ];

  const { Story } = defineMeta({
    title: 'Components/Calendar/ConsumptionConfirmDialog',
    component: ConsumptionConfirmDialog,
    tags: ['autodocs'],
    args: { bookingId: 'b-1', productId: 'p-botox', onclose: fn(), oncompleted: fn() },
  });
</script>

<Story name="Recipe rows" beforeEach={serve({ accruals: [] }, recipe)} />

<!-- Spec 133 (coordinator C1): the appointment's supplies already left with
     the sale that charges it, so completion offers no recipe to issue again. -->
<Story
  name="Supplies already out with the sale"
  beforeEach={serve(
    {
      accruals: [],
      issuedAtSale: { ticketId: 't-1', humanId: 'POS-2026-00161', lineId: 'l-1', at: '' },
    },
    recipe,
  )}
/>

<Story
  name="Supplies already out with the sale · Phone"
  beforeEach={serve(
    {
      accruals: [],
      issuedAtSale: { ticketId: 't-1', humanId: 'POS-2026-00161', lineId: 'l-1', at: '' },
    },
    recipe,
  )}
  globals={{ viewport: { value: 'phone', isRotated: false } }}
/>
