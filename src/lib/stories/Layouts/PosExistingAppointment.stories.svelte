<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { fn } from 'storybook/test';
  import ScheduleStep from '$lib/components/pos/ScheduleStep.svelte';
  import SellCart133 from './_fixtures/SellCart133.svelte';
  import { appointments, botox } from './_fixtures/pos-appointment';
  import { pageAt } from './_fixtures/shell';

  const ticketId = 'sale-demo-133';
  const lineId = 'line-demo-133';
  const { Story } = defineMeta({
    title: 'Layouts/POS/Existing Appointment',
    parameters: pageAt('/pos/sell'),
  });

  function scheduleFixture() {
    const realFetch = globalThis.fetch;
    const ticketPath = `/api/pos/tickets/${ticketId}`;
    let bookingId: string | null = null;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === ticketPath + '?appointments') {
        return Response.json({
          ticket: { customerName: 'Ana Torres', partyId: 'party-demo', status: 'submitted' },
          lines: [
            {
              id: lineId,
              kind: 'service',
              description: botox.name,
              finProductId: botox.productId,
              bookingId,
              planId: null,
            },
          ],
          appointments: bookingId ? appointments.slice(1) : appointments,
        });
      }
      if (url === ticketPath + '/schedule' && init?.method === 'POST') {
        const choice = appointments[0];
        bookingId = choice.bookingId;
        return Response.json({
          booking: { id: bookingId, startTime: choice.startTime },
          created: false,
          linked: true,
        });
      }
      return realFetch(input, init);
    };
    return () => {
      globalThis.fetch = realFetch;
    };
  }
</script>

<Story name="Cart with a matching appointment">
  {#snippet template()}<SellCart133 />{/snippet}
</Story>

<Story name="Cart from the agenda">
  {#snippet template()}<SellCart133 fromAgenda />{/snippet}
</Story>

<Story name="Schedule a paid service" beforeEach={scheduleFixture}>
  {#snippet template()}
    <ScheduleStep
      {ticketId}
      eventTypes={[]}
      resources={[]}
      stockEnabled={false}
      timeZone="America/Lima"
      mutationScope="org-demo"
      onexit={fn()}
    />
  {/snippet}
</Story>
