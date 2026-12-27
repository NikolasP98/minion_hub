<script lang="ts">
  import { invalidate } from '$app/navigation';
  import { toastError, toastSuccess } from '$lib/state/ui/toast.svelte';
  import { Check, Building2 } from 'lucide-svelte';
  import * as m from '$lib/paraglide/messages';
  import { iconSizes, Button } from '$lib/components/ui';
  import type { AvailableSharedIdentity } from '$server/services/shared-identity.service';

  let { sharedIdentities }: { sharedIdentities: AvailableSharedIdentity[] } = $props();

  let busy = $state<string | null>(null);

  async function toggle(s: AvailableSharedIdentity) {
    busy = s.identityId;
    try {
      const res = s.subscribed
        ? await fetch(
            `/api/shared-identities/${encodeURIComponent(s.identityId)}?${new URLSearchParams({
              organizationId: s.organizationId,
            })}`,
            { method: 'DELETE' },
          )
        : await fetch('/api/shared-identities', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ identityId: s.identityId }),
          });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? 'failed');
      toastSuccess(s.subscribed ? m.shared_toastRemoved() : m.shared_toastAdded());
      await invalidate('app:shared-identities');
    } catch (e) {
      toastError(e instanceof Error ? e.message : m.shared_toastError());
    } finally {
      busy = null;
    }
  }
</script>

{#if sharedIdentities.length > 0}
  <div class="bg-bg2 border border-border rounded-md overflow-hidden">
    <div class="px-3 py-2.5 border-b border-border">
      <div
        class="text-[length:var(--font-size-telemetry)] uppercase tracking-wider text-muted font-semibold"
      >
        {m.shared_inboxesTitle()}
      </div>
      {#if sharedIdentities.some((identity) => !identity.revokeOnly)}
        <div class="text-[length:var(--font-size-label)] text-muted-foreground mt-0.5">
          {m.shared_inboxesSubtitle()}
        </div>
      {/if}
    </div>
    <div class="divide-y divide-border/60">
      {#each sharedIdentities as s (s.identityId)}
        <div class="flex items-center gap-3 px-3 py-2.5">
          <span class="grid place-items-center h-6 w-6 rounded-full bg-bg3/50 text-muted shrink-0">
            <Building2 size={iconSizes.sm} />
          </span>
          <span class="flex-1 min-w-0">
            {#if s.revokeOnly}
              <span class="t-body text-foreground">{m.shared_unavailableInboxAccess()}</span>
            {:else}
              <span class="block text-sm text-foreground truncate">
                {s.displayName ?? s.ownerName ?? s.externalId}
              </span>
              <span
                class="block text-[length:var(--font-size-label)] text-muted-foreground truncate"
                >{s.externalId}</span
              >
            {/if}
          </span>
          <Button
            variant="ghost"
            size={s.revokeOnly ? 'touch' : 'xs'}
            class="inline-flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-md cursor-pointer border disabled:opacity-50
              {s.subscribed
              ? 'bg-accent/15 text-link border-accent/30 hover:bg-accent/25'
              : 'bg-transparent text-foreground border-border hover:bg-muted/30'}"
            loading={busy === s.identityId}
            onclick={() => toggle(s)}
          >
            {#if s.revokeOnly}
              {m.shared_removeFromFeed()}
            {:else if s.subscribed}
              <Check size={iconSizes.xs} />
              {m.shared_inFeed()}
            {:else}
              {m.shared_addToFeed()}
            {/if}
          </Button>
        </div>
      {/each}
    </div>
  </div>
{/if}
