<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import UomPicker from '$lib/components/stock/UomPicker.svelte';

  // The stock unit picker: presets plus the org's own units, one entry per unit
  // whatever its capitalisation (the org's spelling wins). "Other unit…" swaps in a text input.
  const { Story } = defineMeta({
    title: 'Components/Forms/UomPicker',
    component: UomPicker,
    tags: ['autodocs'],
    argTypes: { disabled: { control: 'boolean' } },
    args: { id: 'uom', label: 'Unit', value: 'Unidad', options: [] },
  });
</script>

<Story name="Presets only">
  {#snippet template(args)}<div class="w-64"><UomPicker {...args} /></div>{/snippet}
</Story>

<Story
  name="Org stores lowercase unidad"
  args={{ id: 'uom-org', value: 'unidad', options: ['unidad', 'Jeringa', 'ml'] }}
>
  {#snippet template(args)}<div class="w-64"><UomPicker {...args} /></div>{/snippet}
</Story>
