<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import FormField from '$lib/components/ui/foundations/FormField.svelte';
  import { Input } from '$lib/components/ui';

  // The hub field: owns the label, helper, error and every id; the control spreads what it gets.
  const { Story } = defineMeta({
    title: 'Atoms/Forms/Field',
    component: FormField,
    tags: ['autodocs'],
  });
</script>

<script lang="ts">
  let email = $state('');
  let phone = $state('');
</script>

<Story name="With error">
  {#snippet template()}
    <FormField
      label="Email"
      helper="We send the receipt here."
      error="Enter an email address."
      required
    >
      {#snippet children(control)}
        <input {...control} class="story-input" type="email" bind:value={email} />
      {/snippet}
    </FormField>
  {/snippet}
</Story>

<!-- The package Input inside the field: its name is the field label, through aria-labelledby. -->
<Story name="With package input">
  {#snippet template()}
    <FormField label="Phone" helper="Include the country code.">
      {#snippet children(control)}
        <Input {...control} type="tel" bind:value={phone} />
      {/snippet}
    </FormField>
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
