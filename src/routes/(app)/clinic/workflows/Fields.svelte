<script lang="ts" module>
  export type WorkflowField = {
    name: string;
    label: string;
    value?: string;
    type?: 'date' | 'datetime-local' | 'text' | 'long';
    required?: boolean;
    seconds?: boolean;
    options?: Array<{ value: string; label: string }>;
  };
</script>

<script lang="ts">
  import { Input, Select, Textarea } from '@minion-stack/ui';
  import { DateInput } from '$lib/components/ui';
  import { FormField } from '$lib/components/ui/foundations';
  let { fields }: { fields: WorkflowField[] } = $props();
</script>

{#each fields as field (field.name)}
  <FormField label={field.label} required={field.required ?? false}>
    {#snippet children(control)}
      {#if field.options}
        <Select
          {...control}
          name={field.name}
          options={field.options}
          value={field.value ?? field.options[0]?.value ?? ''}
        />
      {:else if field.type === 'long'}
        <Textarea {...control} name={field.name} value={field.value ?? ''} maxlength={4000} />
      {:else if field.type === 'date' || field.type === 'datetime-local'}
        <DateInput
          {...control}
          name={field.name}
          kind={field.type}
          step={field.seconds ? 1 : undefined}
          value={field.value ?? ''}
        />
      {:else}
        <Input
          {...control}
          name={field.name}
          type="text"
          value={field.value ?? ''}
          maxlength={160}
          autocomplete="off"
        />
      {/if}
    {/snippet}
  </FormField>
{/each}
