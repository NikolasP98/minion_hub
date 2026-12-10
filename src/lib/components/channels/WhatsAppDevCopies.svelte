<script lang="ts">
  import { onMount } from 'svelte';
  import { Button, Input } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import WhatsAppQrPairing from './WhatsAppQrPairing.svelte';

  let { serverId }: { serverId: string } = $props();
  const endpoint = $derived(
    `/api/servers/${encodeURIComponent(serverId)}/channels/whatsapp-dev-copies`,
  );
  type Copy = { accountId: string; lastDigits: string };
  let copies = $state<Copy[]>([]);
  let pairing = $state(false);
  let editing = $state<string | null>(null);
  let removing = $state<string | null>(null);
  let to = $state('');
  let text = $state('');
  let busy = $state(false);
  let notice = $state('');
  let failed = $state(false);
  let visible = $state(false);
  const lifetime = new AbortController();

  async function refresh() {
    try {
      const response = await fetch(endpoint, { signal: lifetime.signal });
      if (!response.ok) return;
      const body: { copies: Copy[] } = await response.json();
      copies = body.copies;
      visible = true;
    } catch {
      // Unavailable or unauthorized: do not expose the pairing action.
    }
  }

  onMount(() => {
    void refresh();
    return () => lifetime.abort();
  });

  async function act(action: 'send' | 'remove', accountId: string) {
    if (busy) return;
    busy = true;
    notice = '';
    failed = false;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: lifetime.signal,
        body: JSON.stringify(
          action === 'send'
            ? { action, accountId, to: to.replace(/^\+/, ''), text }
            : { action, accountId },
        ),
      });
      if (!response.ok) throw new Error('Not confirmed');
      if (action === 'send') {
        notice = m.waDevCopy_sent();
      } else {
        const result: { remoteUnlinked: boolean } = await response.json();
        notice = result.remoteUnlinked ? m.waDevCopy_removed() : m.waDevCopy_removedLocally();
      }
      editing = null;
      removing = null;
      to = '';
      text = '';
      await refresh();
    } catch {
      failed = true;
      notice = action === 'send' ? m.waDevCopy_sendUnknown() : m.waDevCopy_removeUnknown();
    } finally {
      busy = false;
    }
  }
</script>

{#if visible}
  <section class="surface-1 flex flex-col gap-3 rounded-lg p-4" aria-label={m.waDevCopy_title()}>
    <h3 class="t-title">{m.waDevCopy_title()}</h3>
    <p class="t-caption">{m.waDevCopy_help()}</p>
    {#each copies as copy (copy.accountId)}
      <div class="flex flex-wrap items-center gap-2">
        <span class="t-label">…{copy.lastDigits}</span>
        <Button variant="outline" onclick={() => (editing = copy.accountId)} disabled={busy}
          >{m.waDevCopy_test()}</Button
        >
        <Button variant="ghost" onclick={() => (removing = copy.accountId)} disabled={busy}
          >{m.waDevCopy_remove()}</Button
        >
      </div>
      {#if editing === copy.accountId}
        <form
          class="flex flex-col gap-2"
          onsubmit={(event) => {
            event.preventDefault();
            void act('send', copy.accountId);
          }}
        >
          <Input id="wa-dev-copy-to" type="tel" label={m.waDevCopy_to()} bind:value={to} />
          <Input id="wa-dev-copy-text" label={m.waDevCopy_text()} bind:value={text} />
          <Button type="submit" disabled={busy || !to.trim() || !text.trim()}
            >{m.waDevCopy_send()}</Button
          >
        </form>
      {/if}
      {#if removing === copy.accountId}
        <div class="flex flex-wrap items-center gap-2">
          <p class="t-caption">{m.waDevCopy_removeConfirm()}</p>
          <Button
            variant="outline"
            onclick={() => void act('remove', copy.accountId)}
            disabled={busy}>{m.waDevCopy_remove()}</Button
          >
          <Button variant="ghost" onclick={() => (removing = null)}>{m.waDevCopy_cancel()}</Button>
        </div>
      {/if}
    {/each}
    {#if pairing}
      <WhatsAppQrPairing
        {serverId}
        channelId="dev-copy"
        devCopy
        onpaired={() => {
          pairing = false;
          void refresh();
        }}
      />
    {:else}
      <div>
        <Button variant="outline" onclick={() => (pairing = true)}>{m.waDevCopy_add()}</Button>
      </div>
    {/if}
    {#if notice}<p role={failed ? 'alert' : 'status'} class="t-caption">{notice}</p>{/if}
  </section>
{/if}
