<script lang="ts">
  import { invalidate } from '$app/navigation';
  import { Textarea } from '@minion-stack/ui';
  import * as m from '$lib/paraglide/messages';
  import { Button } from '$lib/components/ui';
  import { can } from '$lib/state/features/permissions.svelte';
  import { toastSuccess } from '$lib/state/ui/toast.svelte';
  import { BUSINESS_DESCRIPTION_MAX_LENGTH } from './business-description';

  /** Mount one per organization (`{#key}`): the draft must not follow an organization switch. */
  let { description }: { description: string } = $props();

  const canEdit = $derived(can('settings:manage'));
  // svelte-ignore state_referenced_locally
  let draft = $state(description);
  let saving = $state(false);
  let failed = $state<string | null>(null);

  async function save() {
    saving = true;
    failed = null;
    try {
      const res = await fetch('/api/crm/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ businessDescription: draft }),
      });
      if (!res.ok) throw new Error(String(res.status));
      draft = ((await res.json()) as { businessDescription: string }).businessDescription;
      toastSuccess(m.crm_business_saved());
      await invalidate('crm:settings');
    } catch {
      failed = m.crm_business_save_failed();
    } finally {
      saving = false;
    }
  }
</script>

<section class="business">
  <Textarea
    label={m.crm_business_label()}
    helper={m.crm_business_hint()}
    rows={3}
    maxlength={BUSINESS_DESCRIPTION_MAX_LENGTH}
    readonly={!canEdit}
    bind:value={draft}
  />
  <p class="t-caption">{m.crm_business_example()}</p>
  {#if canEdit}
    {#if failed}<p class="t-body failed" role="alert">{failed}</p>{/if}
    <div class="foot">
      <Button
        size="sm"
        onclick={save}
        loading={saving}
        disabled={saving || draft.trim() === description}
      >
        {m.common_save()}
      </Button>
      <span class="t-caption">{draft.length}/{BUSINESS_DESCRIPTION_MAX_LENGTH}</span>
    </div>
  {:else}
    <p class="t-caption">{m.crm_business_read_only()}</p>
  {/if}
</section>

<style>
  .business {
    display: grid;
    gap: var(--space-3);
    max-width: 40rem;
  }
  .foot {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }
  .failed {
    color: var(--color-danger-fg);
  }
</style>
