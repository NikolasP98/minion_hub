<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import FormField from '$lib/components/ui/foundations/FormField.svelte';

  // The hub field: owns the label, helper, error and every id; the control spreads what it gets.
  const { Story } = defineMeta({
    title: 'Atoms/Forms/Field',
    component: FormField,
    tags: ['autodocs'],
  });
</script>

<script lang="ts">
  let email = $state('');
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
