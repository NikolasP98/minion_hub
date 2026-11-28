<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import FieldGroup from '$lib/components/ui/foundations/FieldGroup.svelte';
  import { Input } from '$lib/components/ui';

  // Arranges controls that already carry their own labels; the group itself is named.
  const { Story } = defineMeta({
    title: 'Atoms/Forms/FieldGroup',
    component: FieldGroup,
    tags: ['autodocs'],
  });
</script>

<Story name="Row">
  {#snippet template()}
    <FieldGroup label="Opening hours" direction="row">
      <Input label="Opens" value="09:00" />
      <Input label="Closes" value="18:00" />
    </FieldGroup>
  {/snippet}
</Story>
