<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import LiveIndicator from '$lib/components/LiveIndicator.svelte';

  const { Story } = defineMeta({
    title: 'Components/Shared/LiveIndicator',
    component: LiveIndicator,
    tags: ['autodocs'],
  });
</script>

<Story name="Default" />
<Story name="Custom label and interval" args={{ label: 'Activity · Live', intervalMs: 8000 }} />
