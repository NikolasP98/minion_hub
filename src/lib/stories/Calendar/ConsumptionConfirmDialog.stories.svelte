<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { fn } from 'storybook/test';
  import ConsumptionConfirmDialog from '$lib/components/scheduling/ConsumptionConfirmDialog.svelte';

  // The dialog reads its completion preview (`GET …/[id]/complete`) itself.
  // Storybook serves no API, so each story answers that read (and the
  // completion POST) with a fixed body for as long as it is shown.
  type Answer = { accruals: unknown[]; issuedAtSale?: unknown };
  function serve(accruals: Answer, consumption: unknown[]) {
    return () => {
      const real = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') return Response.json({ ok: true, stockWarning: null });
        if (url.endsWith('/complete'))
          return Response.json({
            completionRevision: 'c1.story',
            issuedAtSale: accruals.issuedAtSale ?? null,
            accruals: accruals.accruals,
            defaults: consumption,
          });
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

<!-- Inside a page: the host draws the frame and adds its own line under each row. -->
<Story name="In a page, with a host line" beforeEach={serve({ accruals: [] }, recipe)}>
  {#snippet template(args)}
    <div class="max-w-sm">
      <ConsumptionConfirmDialog {...args}>
        {#snippet frame({ body, footer })}
          {@render body()}
          <div class="mt-3">{@render footer()}</div>
        {/snippet}
        {#snippet rowNote(row)}<span class="t-caption">12 → {12 - row.actual} left</span>{/snippet}
      </ConsumptionConfirmDialog>
    </div>
  {/snippet}
</Story>
