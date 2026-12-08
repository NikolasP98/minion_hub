<script lang="ts">
  import SellCart, { type CartLine } from '$lib/components/pos/SellCart.svelte';
  import { appointments, botox } from './pos-appointment';

  let { fromAgenda = false }: { fromAgenda?: boolean } = $props();

  // svelte-ignore state_referenced_locally -- starting cart per story, then owned by cashier actions
  let lines = $state<CartLine[]>([
    {
      sellable: botox,
      qty: 1,
      unitPrice: 900,
      discount: 0,
      bookingId: fromAgenda ? appointments[0].bookingId : null,
    },
  ]);
</script>

<SellCart
  bind:lines
  settings={{ allowPriceOverride: false }}
  {appointments}
  timeZone="America/Lima"
/>
