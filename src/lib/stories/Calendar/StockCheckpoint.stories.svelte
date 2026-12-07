<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import StockCheckpointFixture from '../_fixtures/StockCheckpointFixture.svelte';

  const { Story } = defineMeta({
    title: 'Components/Calendar/Stock checkpoint',
    component: StockCheckpointFixture,
    parameters: { layout: 'fullscreen' },
  });
</script>

<Story name="Before" args={{ enabled: false }} />
<Story name="After" args={{ enabled: true }} />
<Story name="Movement before" args={{ enabled: false, movement: true }} />
<Story name="Movement after" args={{ enabled: true, movement: true }} />
