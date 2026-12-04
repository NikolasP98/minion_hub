<script lang="ts">
  import Popover from './Popover.svelte';

  let { viewportContained = false }: { viewportContained?: boolean } = $props();
</script>

<Popover {viewportContained} labelledBy="fixture-trigger">
  {#snippet trigger()}<span id="fixture-trigger">Open panel</span>{/snippet}
  {#snippet children()}<div data-testid="panel-body">Panel body</div>{/snippet}
</Popover>
