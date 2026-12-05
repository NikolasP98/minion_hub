<script lang="ts">
  import { readBookingDeepLink } from '../booking-deep-link.svelte';

  let {
    searchParams,
    open,
    replaceUrl,
  }: {
    searchParams: () => URLSearchParams;
    open: (id: string) => void;
    replaceUrl: (params: URLSearchParams) => void;
  } = $props();

  // One-time config, as the calendar pages pass it.
  // svelte-ignore state_referenced_locally
  readBookingDeepLink({ searchParams, open, replaceUrl });
</script>
