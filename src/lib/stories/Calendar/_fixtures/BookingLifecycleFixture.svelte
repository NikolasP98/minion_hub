<script lang="ts">
  import { onMount, type ComponentProps } from 'svelte';
  import { languageTag, setLanguageTag } from '$lib/paraglide/runtime';
  import BookingCalendar from '$lib/components/scheduling/BookingCalendar.svelte';

  let args: ComponentProps<typeof BookingCalendar> = $props();
  let ready = $state(false);
  let opened = $state('');
  onMount(() => {
    const previous = languageTag();
    setLanguageTag('es');
    ready = true;
    return () => setLanguageTag(previous);
  });
</script>

{#if ready}
  <div style="height: 72vh; display: flex; flex-direction: column;">
    <BookingCalendar {...args} onopen={(id) => (opened = id)} />
  </div>
  <output aria-label="Cita abierta">{opened}</output>
{/if}
