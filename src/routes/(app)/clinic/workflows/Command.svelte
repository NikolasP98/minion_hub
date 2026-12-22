<script lang="ts">
  import { deserialize, enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import * as m from '$lib/paraglide/messages';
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
    recoverReceipt = false,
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
    recoverReceipt?: boolean;
  } = $props();
  // TODO(handoff): Complete confirmed source discard and reload recovery. This
  // receipt lookup retains the key in this form only. See the clinic parity proposal.
  let uncertain = $state<{ caseId: string; requestId: string } | null>(null);
  let checking = $state(false);
  let saving = $state(false);
  let receipt = $state<'committed' | 'unknown' | 'unavailable'>('unknown');

  const afterSave: SubmitFunction = ({ cancel, formData }) => {
    if (!recoverReceipt) return;
    if (uncertain || saving) {
      cancel();
      return;
    }
    const submitted = {
      caseId: String(formData.get('caseId')),
      requestId: String(formData.get('requestId')),
    };
    saving = true;
    return async ({ result, update }) => {
      saving = false;
      if (
        result.type === 'error' &&
        (result.status === undefined || result.status >= 500) &&
        caseId === submitted.caseId
      ) {
        uncertain = submitted;
        receipt = 'unknown';
        return;
      }
      await update();
    };
  };

  async function checkReceipt() {
    const target = uncertain;
    if (!target || checking) return;
    checking = true;
    try {
      const fields = new FormData();
      fields.set('caseId', target.caseId);
      fields.set('requestId', target.requestId);
      const response = await fetch('?/commercialReceipt', {
        method: 'POST',
        headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
        body: fields,
      });
      const result = deserialize(await response.text());
      if (caseId !== target.caseId) return;
      if (result.type !== 'success') {
        receipt = 'unavailable';
      } else if (result.data?.committed === true) {
        receipt = 'committed';
        uncertain = null;
        await invalidateAll();
      } else {
        receipt = 'unknown';
      }
    } catch {
      if (receipt !== 'committed') receipt = 'unavailable';
    } finally {
      checking = false;
    }
  }
</script>

<form method="POST" action="?/save" use:enhance={afterSave} class="grid gap-3">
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
      <Button type="submit" variant="secondary" loading={saving} disabled={uncertain !== null}
        >{label}</Button
      >
    </div>
  {/if}
  {#if uncertain}
    <div>
      <p role="status">
        {receipt === 'unavailable'
          ? m.clinic_flow_receipt_unavailable()
          : m.clinic_flow_receipt_unknown()}
      </p>
      <Button type="button" variant="secondary" loading={checking} onclick={checkReceipt}
        >{m.clinic_flow_check_receipt()}</Button
      >
    </div>
  {:else if receipt === 'committed'}
    <p role="status">{m.clinic_flow_receipt_confirmed()}</p>
  {/if}
</form>
