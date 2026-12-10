<script lang="ts">
  import SellCart, {
    type CartLine,
    type SellCartSellable,
  } from '$lib/components/pos/SellCart.svelte';
  import Toaster from '$lib/components/layout/Toaster.svelte';

  const service = (productId: string, name: string, unitPrice: number): SellCartSellable => ({
    productId,
    name,
    unitPrice,
    code: productId,
    category: null,
    active: true,
    kind: 'service',
    stockQty: null,
    hasMapping: true,
  });
  const original = service('old', 'Servicio original', 900);
  const alternatives = [
    original,
    service('same', 'Servicio mismo precio', 900),
    service('different', 'Servicio precio distinto', 950),
  ];
  const appointments = [
    {
      bookingId: 'checkout-fixture',
      productId: original.productId,
      status: 'accepted',
      startTime: '2026-12-06T23:00:00.000Z',
    },
  ];
  let lines = $state<CartLine[]>([
    {
      sellable: original,
      qty: 1,
      unitPrice: 900,
      discount: 50,
      bookingId: appointments[0].bookingId,
    },
  ]);
</script>

<main class="surface-1 p-4">
  <h1 class="t-title">Caja de prueba</h1>
  <SellCart
    bind:lines
    settings={{ allowPriceOverride: false }}
    {appointments}
    serviceChoices={alternatives}
    allowBookingServiceChange
    timeZone="America/Lima"
  />
  <output data-fixture-cart hidden>{JSON.stringify(lines)}</output>
  <Toaster />
</main>
