<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import FormFieldset from '$lib/components/ui/foundations/FormFieldset.svelte';
  import { Checkbox } from '@minion-stack/ui';

  // A native fieldset: the legend names a group of checkboxes or radios.
  const { Story } = defineMeta({
    title: 'Atoms/Forms/Fieldset',
    component: FormFieldset,
    tags: ['autodocs'],
  });
</script>

<Story name="Checkbox group">
  {#snippet template()}
    <FormFieldset legend="Reminders" helper="Choose at least one channel." required>
      <Checkbox label="WhatsApp" checked />
      <Checkbox label="Email" />
    </FormFieldset>
  {/snippet}
</Story>
