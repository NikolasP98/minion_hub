<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import PartyPicker from '$lib/components/crm/PartyPicker.svelte';

  const { Story } = defineMeta({
    title: 'Components/Forms/PartyPicker',
    component: PartyPicker,
    tags: ['autodocs'],
    args: { allowCreate: false, types: 'person,company' },
  });
</script>

<Story name="Search field">
  {#snippet template(args)}
    <div class="w-80"><PartyPicker {...args} /></div>
  {/snippet}
</Story>

<Story name="Visible field label" args={{ label: 'Supplier' }}>
  {#snippet template(args)}
    <div class="w-80"><PartyPicker {...args} /></div>
  {/snippet}
</Story>
