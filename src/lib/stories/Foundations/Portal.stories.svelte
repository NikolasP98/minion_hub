<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import Portal from '$lib/components/ui/foundations/Portal.svelte';

  // The note is written inside a clipped box but rendered at the end of <body>, so it is not cut off.
  const { Story } = defineMeta({
    title: 'Atoms/Layout/Portal',
    component: Portal,
    tags: ['autodocs'],
  });
</script>

<Story name="To body">
  {#snippet template()}
    <div class="story-clip">
      <p>This box clips its overflow.</p>
      <Portal>
        <p class="story-note">Rendered at the end of the page body, outside the clipped box.</p>
      </Portal>
    </div>
  {/snippet}
</Story>

<style>
  .story-clip {
    height: var(--space-12);
    overflow: hidden;
    padding: var(--space-2);
    border: 1px dashed var(--color-border-default);
    color: var(--color-text-primary);
  }
  .story-note {
    padding: var(--space-2);
    color: var(--color-text-primary);
  }
</style>
