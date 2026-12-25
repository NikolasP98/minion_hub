<script lang="ts">
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { Button } from '$lib/components/ui';
  import type { Snippet } from 'svelte';
  import Fields, { type WorkflowField } from './Fields.svelte';

  let {
    action,
    label,
    caseId,
    revision,
    requestId,
    rowId,
    fields = [],
    children,
    submit = true,
    onSave,
    locked = false,
  }: {
    action: string;
    label: string;
    caseId: string;
    revision: number;
    requestId: string;
    rowId: string;
    fields?: WorkflowField[];
    children?: Snippet;
    submit?: boolean;
    onSave?: SubmitFunction;
    locked?: boolean;
  } = $props();
</script>

<form method="POST" action="?/save" use:enhance={onSave} class="grid gap-3">
  <input type="hidden" name="command" value={action} />
  <input type="hidden" name="caseId" value={caseId} />
  <input type="hidden" name="revision" value={revision} />
  <input type="hidden" name="requestId" value={requestId} />
  {#if !fields.some((field) => field.name === 'rowId')}
    <input type="hidden" name="rowId" value={rowId} />
  {/if}
  <Fields {fields} />
  {@render children?.()}
  {#if submit}
    <div>
      <Button type="submit" variant="secondary" disabled={locked}>{label}</Button>
    </div>
  {/if}
</form>
