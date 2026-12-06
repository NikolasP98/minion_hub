<script lang="ts">
  import Stepper from '../Stepper.svelte';

  const steps = [{ title: 'Identity' }, { title: 'Review' }];
  let step = $state(0);
  let { linear = false }: { linear?: boolean } = $props();
</script>

<Stepper label="Agent setup" {steps} {linear} bind:step>
  {#snippet children(api)}
    {#each steps as item, index (item.title)}
      <div {...api.getContentProps({ index })}>{item.title} settings</div>
    {/each}
  {/snippet}
</Stepper>
