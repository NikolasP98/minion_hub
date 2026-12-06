<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { fn } from 'storybook/test';
  import { Button } from '$lib/components/ui';
  import StockItemPicker from '$lib/components/stock/StockItemPicker.svelte';

  const items = [
    { id: 's1', code: 'GAUZE', name: 'Sterile gauze', uom: 'pack' },
    { id: 's2', code: 'GLOVE', name: 'Nitrile gloves', uom: 'box' },
    { id: 's3', code: 'CLEANSE', name: 'Cleansing gel', uom: 'bottle' },
  ];
  const { Story } = defineMeta({
    title: 'Components/Forms/StockItemPicker',
    component: StockItemPicker,
    tags: ['autodocs'],
    parameters: { docs: { story: { inline: false, height: '640px' } } },
    args: { items, onPick: fn(), allowCreate: false, open: true },
  });
</script>

<script lang="ts">
  let browse = $state(false);
</script>

<Story name="Open">
  {#snippet template(args)}
    <StockItemPicker {...args} />
  {/snippet}
</Story>

<Story name="Open from a button" args={{ open: false }}>
  {#snippet template(args)}
    <Button aria-haspopup="dialog" onclick={() => (browse = true)}>Browse stock items</Button>
    <StockItemPicker {...args} bind:open={browse} />
  {/snippet}
</Story>
