<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import Dialog from '$lib/components/ui/foundations/Dialog.svelte';
  import { FormField } from '$lib/components/ui/foundations';
  import { Button } from '$lib/components/ui';

  // The shared modal dialog: named by its title, the page behind inert, focus back on close.
  const { Story } = defineMeta({
    title: 'Atoms/Overlays/Dialog',
    component: Dialog,
    tags: ['autodocs'],
    parameters: { docs: { story: { inline: false, height: '420px' } } },
  });
</script>

<script lang="ts">
  let open = $state(true);
  let name = $state('Alpha Clinic');
</script>

<Story name="Edit form">
  {#snippet template()}
    <Button size="sm" onclick={() => (open = true)}>Edit customer</Button>
    <Dialog bind:open title="Edit customer" description="Changes apply to every open record.">
      <FormField label="Name" required>
        {#snippet children(control)}<input
            {...control}
            class="story-input"
            bind:value={name}
          />{/snippet}
      </FormField>
      {#snippet footer()}
        <Button variant="ghost" onclick={() => (open = false)}>Cancel</Button>
        <Button variant="primary" onclick={() => (open = false)}>Save</Button>
      {/snippet}
    </Dialog>
  {/snippet}
</Story>

<style>
  .story-input {
    width: 100%;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    font: inherit;
    background: var(--color-surface-1);
    color: var(--color-text-primary);
  }
</style>
