<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import ErrorSummary from '$lib/components/ui/foundations/ErrorSummary.svelte';
  import FormField from '$lib/components/ui/foundations/FormField.svelte';

  // After a failed submit: every field error listed at the top; each link focuses its field.
  const { Story } = defineMeta({
    title: 'Atoms/Forms/ErrorSummary',
    component: ErrorSummary,
    tags: ['autodocs'],
  });
</script>

<Story name="Two errors">
  {#snippet template()}
    <div class="story-form">
      <ErrorSummary
        title="Fix 2 fields to continue"
        errors={[
          { id: 'story-name', message: 'Enter the customer’s name.' },
          { id: 'story-email', message: 'Enter an email address.' },
        ]}
      />
      <FormField id="story-name" label="Name" error="Enter the customer’s name." required>
        {#snippet children(control)}
          <input {...control} class="story-input" />
        {/snippet}
      </FormField>
      <FormField id="story-email" label="Email" error="Enter an email address." required>
        {#snippet children(control)}
          <input {...control} class="story-input" type="email" />
        {/snippet}
      </FormField>
    </div>
  {/snippet}
</Story>

<style>
  .story-form {
    display: grid;
    gap: var(--space-4);
    max-width: 28rem;
  }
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
