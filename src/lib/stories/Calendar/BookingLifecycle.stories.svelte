<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { languageTag, setLanguageTag } from '$lib/paraglide/runtime';
  import BookingCalendar from '$lib/components/scheduling/BookingCalendar.svelte';
  import type { CalendarBooking } from '$lib/components/scheduling/calendar-window';
  import type { ComponentProps } from 'svelte';
  import { onMount } from 'svelte';

  const appointments: CalendarBooking[] = [
    {
      id: 'demo-open',
      status: 'accepted',
      resourceId: 'ana',
      eventTypeId: 'consultation',
      start: '2025-11-14T14:00:00Z',
      end: '2025-11-14T15:30:00Z',
      attendeeName: 'Carla Mendoza',
    },
    {
      id: 'demo-completed',
      status: 'completed',
      resourceId: 'ana',
      eventTypeId: 'consultation',
      start: '2025-11-14T16:00:00Z',
      end: '2025-11-14T17:30:00Z',
      attendeeName: 'Sofía Reyes',
    },
    {
      id: 'demo-legacy',
      status: 'no_show',
      resourceId: 'luis',
      eventTypeId: 'consultation',
      start: '2025-11-14T14:00:00Z',
      end: '2025-11-14T15:30:00Z',
      attendeeName: 'Diego Santos',
    },
    {
      id: 'demo-cancelled',
      status: 'cancelled',
      resourceId: 'luis',
      eventTypeId: 'consultation',
      start: '2025-11-14T16:00:00Z',
      end: '2025-11-14T17:30:00Z',
      attendeeName: 'Micaela Flores',
    },
  ];

  const { Story } = defineMeta({
    title: 'Components/Calendar/BookingLifecycle',
    component: BookingCalendar,
    render: template,
    args: {
      view: 'day',
      date: '2025-11-14',
      timeZone: 'America/Lima',
      mutationScope: 'scope-demo',
      bookings: appointments,
      resources: [
        { id: 'ana', name: 'Ana' },
        { id: 'luis', name: 'Luis' },
      ],
      eventTypes: [{ id: 'consultation', title: 'Consulta', color: null }],
      startHour: 8,
      endHour: 15,
      onview: () => {},
      ondate: () => {},
      onopen: () => {},
    },
  });
</script>

<script lang="ts">
  let ready = $state(false);
  let opened = $state('');
  onMount(() => {
    const previous = languageTag();
    setLanguageTag('es');
    ready = true;
    return () => setLanguageTag(previous);
  });
</script>

{#snippet template(args: ComponentProps<typeof BookingCalendar>)}
  {#if ready}
    <div style="height: 72vh; display: flex; flex-direction: column;">
      <BookingCalendar {...args} onopen={(id) => (opened = id)} />
    </div>
    <output aria-label="Cita abierta">{opened}</output>
  {/if}
{/snippet}

<Story name="Antes" args={{ bookingLifecycle: false }} />
<Story name="Después" args={{ bookingLifecycle: true }} />
