<script lang="ts">
  import BookingDetailDrawer from '$lib/components/scheduling/BookingDetailDrawer.svelte';
  import { onMount } from 'svelte';

  const original = 'fixture-original';
  const replacement = 'fixture-replacement';
  const oldProduct = 'fixture-aileene';
  const newProduct = 'fixture-saypha';
  const service = (id: string, seq: number, isTarget: boolean, status: string) => ({
    id,
    seq,
    eventTypeId: isTarget ? 'et-saypha' : 'et-aileene',
    eventTypeTitle: isTarget ? 'Rino Sculpt Saypha' : 'Rino Sculpt Aileene',
    productId: isTarget ? newProduct : oldProduct,
    minutes: 60,
    status,
    paid: false,
    price: 900,
    paidAmount: 0,
    currency: 'PEN',
    funding: 'cash',
    ticketIds: [],
    referenced: [],
  });
  let id = $state<string | null>(null);
  let lifecycleToday = $state<string | undefined>(undefined);
  let mode: 'in_place' | 'adopt' = 'in_place';
  let adoptUnlinked = false;
  let applied = false;
  const saleLine = {
    ticketId: 'fixture-sale',
    humanId: 'POS-FIXTURE',
    currency: 'PEN',
    money: { total: '900.00' },
  };
  const quantities = [
    { itemId: 'fixture-a', qty: '1', itemName: 'Aileene Vol. 3', action: 'reverse' },
    { itemId: 'fixture-s', qty: '1', itemName: 'Saypha Volume Plus', action: 'issue' },
  ];
  const summary = () => ({
    mode,
    originalBookingId: original,
    survivingBookingId: mode === 'adopt' ? replacement : original,
    previousTitle: 'Rino Sculpt Aileene',
    nextTitle: 'Rino Sculpt Saypha',
    saleLine: { ...saleLine, action: mode === 'adopt' && !adoptUnlinked ? 'keep' : 'link' },
    stockLines: quantities,
  });
  const receipt = () => ({
    ...summary(),
    correctionId: 'fixture-receipt',
    reason: 'Me equivoqué de servicio',
    reversedEntryId: 'fixture-stock-previous',
    issuedEntryId: 'fixture-stock-next',
    retainedEntryId: null,
  });
  function detail(id: string) {
    const adopted = applied && mode === 'adopt';
    const corrected = applied && mode === 'in_place';
    const isTarget = id === replacement || corrected;
    const member = service(id, id === replacement ? 1 : 0, isTarget, 'completed');
    return {
      booking: {
        id,
        status: 'completed',
        title: member.eventTypeTitle,
        eventTypeId: member.eventTypeId,
        resourceId: 'resource-ana',
        productId: member.productId,
        partyId: null,
        startTime: '2026-12-06T23:00:00.000Z',
        endTime: '2026-12-07T00:00:00.000Z',
        attendeeName: 'Paciente de prueba',
        attendeeEmail: null,
        attendeePhone: null,
        crmContactId: null,
        notes: null,
        clientNote: null,
        updatedAt: '2026-12-06T19:00:00.000Z',
      },
      eventType: { id: member.eventTypeId, title: member.eventTypeTitle },
      resource: { id: 'resource-ana', name: 'Ana · Fixture', profileId: null },
      contact: null,
      statusHistory: [],
      grant: null,
      plan: null,
      series: null,
      accrual: null,
      tickets: [],
      tags: { own: [], service: [], contact: [] },
      products: [],
      unitPrice: 900,
      visit: {
        groupId: 'fixture-visit',
        members: adopted
          ? [service(replacement, 1, true, 'completed')]
          : [
              service(original, 0, corrected, 'completed'),
              service(replacement, 1, true, 'accepted'),
            ],
        ...(adopted
          ? {
              retired: [
                { bookingId: original, title: 'Rino Sculpt Aileene', receiptId: 'fixture-receipt' },
              ],
            }
          : {}),
      },
      ...(!applied
        ? {
            serviceCorrectionHint: {
              bookingId: original,
              lineId: 'fixture-line',
              productId: newProduct,
              description: 'Rino Sculpt Saypha',
              ticketId: 'fixture-sale',
              ticketLabel: 'POS-FIXTURE',
            },
          }
        : {}),
    };
  }

  onMount(() => {
    const query = new URLSearchParams(location.search);
    adoptUnlinked = query.has('adoptUnlinked');
    lifecycleToday = query.has('lifecycle') ? '2026-12-07' : undefined;
    const native = window.fetch;
    window.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/service-correction/preview')) {
        const selection = JSON.parse(String(init?.body));
        mode = selection.mode;
        if (adoptUnlinked && mode === 'adopt' && selection.ticketLineId !== 'fixture-line') {
          return Response.json(
            {
              error: 'line_not_linkable',
              message: 'Confirma qué línea ya se cobró.',
              detail: {
                cause: 'select_sold_service',
                lineId: 'fixture-line',
                ticketLabel: 'POS-FIXTURE',
              },
            },
            { status: 409 },
          );
        }
        return Response.json({
          ...summary(),
          previewHash: 'fixture',
          stock: {
            reverse: 'fixture-stock-previous',
            issue: true,
            retain: null,
            reserve: false,
            recipe: [],
          },
        });
      }
      if (url.includes('/service-correction')) {
        if (init?.method !== 'POST') return Response.json(receipt());
        applied = true;
        return Response.json({ receipt: receipt() });
      }
      if (url.includes('/api/scheduling/event-types'))
        return Response.json({
          eventTypes: [
            { id: 'et-aileene', title: 'Rino Sculpt Aileene', productId: oldProduct, length: 60 },
            { id: 'et-saypha', title: 'Rino Sculpt Saypha', productId: newProduct, length: 60 },
          ],
        });
      if (url.includes('/api/scheduling/bookings/'))
        return Response.json(detail(url.includes(replacement) ? replacement : original));
      if (url.includes('/api/tags')) return Response.json({ tags: [] });
      if (url.includes('/api/stock/accruals')) return Response.json({ accruals: [] });
      if (url.includes('/api/stock/consumption')) return Response.json([]);
      if (url.includes('/api/')) return new Response(null, { status: 404 });
      return native(input, init);
    };
    id = original;
    return () => {
      window.fetch = native;
    };
  });
</script>

<BookingDetailDrawer
  bookingId={id}
  {lifecycleToday}
  canEdit
  canCorrect
  timeZone="America/Lima"
  mutationScope="spec149-fixture"
  resources={[{ id: 'resource-ana', name: 'Ana · Fixture' }]}
  onclose={() => (id = null)}
  onnavigate={(next) => (id = next)}
/>
