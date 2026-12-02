<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import Sheet from '$lib/components/ui/foundations/Sheet.svelte';
  import { Button } from '$lib/components/ui';

  // The dialog contract presented as a side or bottom panel.
  const { Story } = defineMeta({
    title: 'Atoms/Overlays/Sheet',
    component: Sheet,
    tags: ['autodocs'],
    parameters: { docs: { story: { inline: false, height: '420px' } } },
  });
</script>

<script lang="ts">
  let open = $state(true);
</script>

<Story name="Right">
  {#snippet template()}
    <Button size="sm" onclick={() => (open = true)}>Booking details</Button>
    <Sheet bind:open title="Booking details" placement="right">
      <p class="text-sm text-foreground">Friday 10:00 · Consultation · 45 min</p>
      {#snippet footer()}
        <Button variant="ghost" onclick={() => (open = false)}>Close</Button>
      {/snippet}
    </Sheet>
  {/snippet}
</Story>
