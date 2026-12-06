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

<Story name="Named by a visible label elsewhere">
  {#snippet template()}
    <div class="flex items-center gap-[var(--space-2)]">
      <span id="sb-number-minutes" class="t-label">Minutes before</span>
      <NumberInput labelledBy="sb-number-minutes" value={30} min={0} size="sm" class="w-20" />
    </div>
  {/snippet}
</Story>
