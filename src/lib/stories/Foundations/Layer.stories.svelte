<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import Layer from '$lib/components/ui/foundations/Layer.svelte';

  // Named stacking tiers instead of z-index numbers: the later tier paints on top.
  const { Story } = defineMeta({
    title: 'Atoms/Layout/Layer',
    component: Layer,
    tags: ['autodocs'],
  });
</script>

<Story name="Tiers">
  {#snippet template()}
    <div class="story-stack">
      <Layer tier="popover" position="absolute" class="story-card story-a">
        <p>popover</p>
      </Layer>
      <Layer tier="sticky" position="absolute" class="story-card story-b">
        <p>sticky (drawn under popover although it comes later)</p>
      </Layer>
    </div>
  {/snippet}
</Story>

<style>
  .story-stack {
    position: relative;
    height: 10rem;
  }
  .story-stack :global(.story-card) {
    width: 14rem;
    padding: var(--space-3);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }
  .story-stack :global(.story-a) {
    top: 0;
    left: 0;
  }
  .story-stack :global(.story-b) {
    top: var(--space-8);
    left: var(--space-8);
  }
</style>
