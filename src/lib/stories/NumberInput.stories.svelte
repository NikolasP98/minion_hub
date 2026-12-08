<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import { fn } from 'storybook/test';
  import NumberInput from '$lib/components/ui/NumberInput.svelte';

  const { Story } = defineMeta({
    title: 'Atoms/Inputs/NumberInput',
    component: NumberInput,
    tags: ['autodocs'],
    argTypes: {
      size: { control: 'select', options: ['sm', 'md'] },
      presentation: { control: 'select', options: ['field', 'bare'] },
      disabled: { control: 'boolean' },
      readonly: { control: 'boolean' },
    },
    args: {
      label: 'Rounds',
      value: 3,
      min: 1,
      max: 10,
      size: 'md',
      presentation: 'field',
      disabled: false,
      readonly: false,
      onValueChange: fn(),
      onValueCommit: fn(),
    },
  });
</script>

<Story name="Default">
  {#snippet template(args)}
    <div class="w-40"><NumberInput {...args} /></div>
  {/snippet}
</Story>

<Story name="Decimal step" args={{ label: 'Tax %', value: 18, min: 0, max: 99.99, step: 0.01 }}>
  {#snippet template(args)}
    <div class="w-40"><NumberInput {...args} /></div>
  {/snippet}
</Story>

<Story name="Empty" args={{ label: 'Retry count', value: null, placeholder: '0' }}>
  {#snippet template(args)}
    <div class="w-40"><NumberInput {...args} /></div>
  {/snippet}
</Story>

<Story name="Out of range" args={{ value: 12 }}>
  {#snippet template(args)}
    <div class="w-40"><NumberInput {...args} /></div>
  {/snippet}
</Story>

<Story name="Zag keyboard opt-in" args={{ engine: 'zag' }}>
  {#snippet template(args)}
    <div class="w-40"><NumberInput {...args} /></div>
  {/snippet}
</Story>

<Story name="Named by a visible label elsewhere">
  {#snippet template()}
    <div class="flex items-center gap-[var(--space-2)]">
      <span id="sb-number-minutes" class="t-label">Minutes before</span>
      <NumberInput labelledBy="sb-number-minutes" value={30} min={0} size="sm" class="w-20" />
    </div>
  {/snippet}
</Story>

<!-- Both fixtures mirror EventTypeEditor's before-buffer label and field styles.
     Keep the viewport and hover state identical when capturing visual evidence. -->
{#snippet eventTypeBuffer(native: boolean)}
  <label class="event-buffer">
    <span id="sb-event-buffer" class="t-caption">Buffer before (min)</span>
    {#if native}
      <input type="number" class="event-buffer-input" value={5} />
    {:else}
      <NumberInput
        presentation="bare"
        labelledBy="sb-event-buffer"
        class="event-buffer-input"
        value={5}
      />
    {/if}
  </label>
{/snippet}

<Story name="Event type buffer before migration">
  {#snippet template()}
    {@render eventTypeBuffer(true)}
  {/snippet}
</Story>

<Story name="Event type buffer after migration">
  {#snippet template()}
    {@render eventTypeBuffer(false)}
  {/snippet}
</Story>

<style>
  .event-buffer {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    width: calc(var(--space-12) * 5);
  }
  .event-buffer :global(.event-buffer-input) {
    border: 1px solid var(--hairline);
    border-radius: var(--radius-lg);
    padding: var(--space-2) var(--space-2);
    background: var(--color-card);
    font-size: var(--font-size-body);
    width: 100%;
  }
</style>
