import type { CartAppointment } from '$lib/components/pos/sell-appointments';
import type { SellCartSellable } from '$lib/components/pos/SellCart.svelte';

export const botox: SellCartSellable = {
  productId: 'service-demo',
  code: 'BTX',
  name: 'Botox',
  category: null,
  unitPrice: 900,
  active: true,
  kind: 'service',
  stockQty: null,
  hasMapping: true,
};

export const appointments: readonly [CartAppointment, CartAppointment] = [
  {
    bookingId: 'appointment-demo-1',
    productId: botox.productId,
    startTime: '2026-11-18T22:15:00Z',
    status: 'accepted',
  },
  {
    bookingId: 'appointment-demo-2',
    productId: botox.productId,
    startTime: '2026-11-19T15:00:00Z',
    status: 'accepted',
  },
];
