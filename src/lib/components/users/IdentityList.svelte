<script lang="ts">
  import { whatsappOn } from '$lib/state/whatsapp-switch.svelte';
  import * as m from '$lib/paraglide/messages';
  import { onMount } from 'svelte';
  import IdentityLinkPopover from './IdentityLinkPopover.svelte';
  import { toastError, toastSuccess } from '$lib/state/ui/toast.svelte';
  import { Button, Popover, Spinner } from '$lib/components/ui';

  type Identity = {
    id: string;
    channel: string;
    channelUserId: string;
    displayName: string | null;
    verifiedAt: number | null;
  };

  let { userId }: { userId: string } = $props();
  const uid = $props.id();

  let identities = $state<Identity[]>([]);
  // Spec 168 owner rule: WhatsApp identities are kept but not shown while it is switched off.
  const shownIdentities = $derived(
    identities.filter((i) => i.channel !== 'whatsapp' || whatsappOn()),
  );
  let loading = $state(false);
  let linkOpen = $state(false);

  const ICON: Record<string, string> = {
    whatsapp: '📱',
    telegram: '✈️',
    discord: '🎮',
    email: '✉️',
  };

  async function load() {
    loading = true;
    try {
      const res = await fetch(`/api/users/${userId}/identities`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { identities: Identity[] };
      identities = data.identities;
    } catch (e) {
      toastError((e as Error).message);
    } finally {
      loading = false;
    }
  }

  async function unlink(id: string) {
    if (!confirm(m.usersui_unlinkIdentityConfirm())) return;
    const res = await fetch(`/api/users/${userId}/identities/${id}`, { method: 'DELETE' });
    if (res.ok) {
      identities = identities.filter((i) => i.id !== id);
      toastSuccess(m.usersui_identityRemoved());
    } else {
      toastError(m.usersui_removeFailed());
    }
  }

  function onLinked() {
    linkOpen = false;
    load();
  }

  onMount(load);
</script>

<div class="bg-bg2 border border-border rounded-md p-3 space-y-2">
  <div
    class="text-[length:var(--font-size-telemetry)] uppercase tracking-wider text-muted font-semibold"
  >
    {m.usersui_linkedIdentities()}
  </div>
  {#if loading}
    <div class="text-muted text-xs inline-flex items-center gap-1.5">
      <Spinner size="xs" />
      {m.common_loading()}
    </div>
  {:else if shownIdentities.length === 0}
    <div class="text-muted text-xs">{m.usersui_noLinkedIdentities()}</div>
  {:else}
    <div class="space-y-1">
      {#each shownIdentities as id (id.id)}
        <div class="flex items-center gap-2 text-xs">
          <span>{ICON[id.channel] ?? '🔗'}</span>
          <span class="text-muted w-20">{id.channel}</span>
          <span class="text-foreground flex-1">{id.displayName ?? id.channelUserId}</span>
          {#if id.verifiedAt}
            <span class="text-success" title={m.usersui_verified()}>✓</span>
          {:else}
            <span class="text-warning" title={m.usersui_pending()}>⏳</span>
          {/if}
          <Button
            variant="ghost"
            size="xs"
            class="text-muted hover:text-destructive bg-transparent border-none cursor-pointer"
            onclick={() => unlink(id.id)}>✕</Button
          >
        </div>
      {/each}
    </div>
  {/if}
  <Popover bind:open={linkOpen} placement="bottom" bare labelledBy="{uid}-link">
    {#snippet trigger()}
      <span
        id="{uid}-link"
        class="text-xs px-2 py-1 rounded bg-transparent border border-border text-foreground hover:bg-muted/30"
      >
        + {m.usersui_linkIdentity()}
      </span>
    {/snippet}
    <IdentityLinkPopover {userId} onCancel={() => (linkOpen = false)} {onLinked} />
  </Popover>
</div>
