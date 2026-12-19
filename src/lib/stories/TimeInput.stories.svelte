<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import TimeInput from '$lib/components/ui/TimeInput.svelte';

  const { Story } = defineMeta({
    title: 'Atoms/Inputs/TimeInput',
    component: TimeInput,
    tags: ['autodocs'],
    args: { label: 'Start time', value: '09:30', min: '09:00', max: '17:30', step: 900 },
  });
</script>

<Story name="Default">
  {#snippet template(args)}
    <div class="w-40"><TimeInput {...args} /></div>
  {/snippet}
</Story>

<Story name="Empty" args={{ value: '' }}>
  {#snippet template(args)}
    <div class="w-40"><TimeInput {...args} /></div>
  {/snippet}
</Story>
