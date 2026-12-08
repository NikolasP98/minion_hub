<script module lang="ts">
  import { defineMeta } from '@storybook/addon-svelte-csf';
  import DateInput from '$lib/components/ui/DateInput.svelte';

  const { Story } = defineMeta({
    title: 'Atoms/Inputs/DateInput',
    component: DateInput,
    tags: ['autodocs'],
    args: { label: 'Appointment date', value: '2026-12-06', min: '2026-12-01' },
  });
</script>

<Story name="Default">
  {#snippet template(args)}
    <div class="w-56"><DateInput {...args} /></div>
  {/snippet}
</Story>

<Story name="Calendar" args={{ picker: 'calendar' }}>
  {#snippet template(args)}
    <div class="w-56"><DateInput {...args} /></div>
  {/snippet}
</Story>

<Story
  name="Date and time"
  args={{ kind: 'datetime-local', value: '2026-12-06T09:30', min: '2026-12-01T00:00' }}
>
  {#snippet template(args)}
    <div class="w-64"><DateInput {...args} /></div>
  {/snippet}
</Story>
