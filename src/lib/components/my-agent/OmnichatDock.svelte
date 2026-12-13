<script lang="ts" module>
  import type { RecentConversation } from '$server/services/messages.service';
  import {
    LatestThreadRequests,
    type OmnichatThreadMessage as CachedThreadMessage,
  } from './omnichat-thread-cache';

  function createDockCache(orgId: string | null, viewerId?: string) {
    return {
      orgId,
      viewerId,
      convos: [] as RecentConversation[],
      loaded: false,
      hasMore: true,
      threads: new Map<string, CachedThreadMessage[]>(),
      requests: new LatestThreadRequests(),
    };
  }

  // Keep the warm cache across remounts, never across a viewer or org switch.
  let dockCache = createDockCache(null);
  function cacheFor(orgId: string | null, viewerId?: string) {
    if (dockCache.orgId !== orgId || dockCache.viewerId !== viewerId)
      dockCache = createDockCache(orgId, viewerId);
    return dockCache;
  }

  const threadKey = (c: RecentConversation) => `${c.channel}:${c.chatId}`;
  const PAGE = 25;
  const LIST_POLL_MS = 60_000;
  const THREAD_POLL_MS = 15_000;
  // An open thread is rechecked even while Realtime is live, so a channel switched off
  // reaches a continuously visible display that never loses focus.
  const THREAD_LIVE_RECHECK_MS = 60_000;
  // A DB commit can reach Broadcast before the server busts its message cache.
  const FRESH_READ: RequestInit = {
    cache: 'no-store',
    headers: { 'cache-control': 'no-cache' },
  };
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { invalidate } from '$app/navigation';
  import { canAct, canViewPath } from '$lib/access/can.svelte';
  import { whatsappOn } from '$lib/state/whatsapp-switch.svelte';
  import { Button, EmptyState, Spinner, iconSizes } from '$lib/components/ui';
  import { buttonKeys } from '$lib/a11y/button-keys';
  import * as m from '$lib/paraglide/messages';
  import {
    MessagesSquare,
    GripVertical,
    PanelRightClose,
    Users,
    ChevronLeft,
    SendHorizontal,
    Paperclip,
  } from 'lucide-svelte';
  import { notesState, togglePanel } from '$lib/state/features/agent-notes.svelte';
  import { setDragContext } from '$lib/utils/drag-context';
  import { fmtTimeAgo } from '$lib/utils/format';
  import ChannelBrandIcon from '$lib/components/channels/ChannelBrandIcon.svelte';
  import { watchMessageChanges } from '$lib/realtime/message-refresh';
  import {
    mergeServerThread,
    settleOptimisticMessage,
    type OmnichatThreadMessage,
  } from './omnichat-thread-cache';

  interface Props {
    /** Render as the slim collapsed rail (used when the panel is collapsed). */
    rail?: boolean;
  }
  const { rail = false }: Props = $props();

  const canRead = $derived(canAct('crm', 'view'));
  // Spec 168 FR-01: the dock is how members without channels:view reach the WhatsApp page.
  // Shown only when the layout's authoritative read says WhatsApp is on for this
  // organisation's build-channel gateway; unknown (null), off or no gateway hide it.
  const canOpenWhatsApp = $derived(
    canViewPath('/channels/whatsapp') && page.data.whatsappActive === true,
  );
  const orgId = $derived(canRead ? (page.data.activeOrgId ?? null) : null);
  const viewerId = $derived(page.data.user?.supabaseId ?? page.data.user?.id);
  const switchGatewayId = $derived(page.data.whatsappSwitchGatewayId ?? null);
  let visibilityGeneration = 0;

  function visibilityGuard() {
    const generation = visibilityGeneration;
    const gateway = switchGatewayId;
    const on = whatsappOn();
    return () =>
      generation === visibilityGeneration && gateway === switchGatewayId && on === whatsappOn();
  }
  const initialCache = untrack(() =>
    browser ? cacheFor(orgId, viewerId) : createDockCache(orgId, viewerId),
  );
  let scope = $state.raw(initialCache);
  let deniedScope = $state.raw<typeof initialCache>();
  const admitted = $derived(canRead && deniedScope !== scope);
  let convos = $state<RecentConversation[]>(initialCache.convos);
  let loaded = $state(initialCache.loaded);
  let hasMore = $state(initialCache.hasMore);
  let loadingMore = $state(false);
  let disposed = false;
  onDestroy(() => {
    disposed = true;
  });

  function isCurrent(cache: typeof initialCache) {
    return (
      !disposed &&
      admitted &&
      cache === scope &&
      cache.orgId === orgId &&
      cache.viewerId === viewerId
    );
  }

  function denyRead(cache: typeof initialCache) {
    if (!isCurrent(cache)) return;
    deniedScope = cache;
    cache.convos = [];
    cache.threads.clear();
    cache.loaded = false;
    void invalidate('app:permissions');
  }

  // ─── Channel filter (header icons) ───
  // 1 channel: inert gray indicator. 2 channels: single-select (gray pair =
  // "all", clicking the active one returns to all). 3+: classic multi-toggle,
  // empty selection = all.
  // Owner rule (spec 168): WhatsApp switched off for the organisation leaves the dock at once;
  // the next read drops it server-side too.
  // Channels this dock's own reads or replies found switched off (404 plugin_disabled),
  // before the layout's switch value catches up.
  let offChannels = $state<string[]>([]);
  const hiddenChannels = $derived(whatsappOn() ? offChannels : [...offChannels, 'whatsapp']);
  const shown = $derived(convos.filter((c) => !hiddenChannels.includes(c.channel)));
  const channels = $derived([...new Set(shown.map((c) => c.channel))].sort());
  let chanSel = $state<string[]>([]);
  const effectiveSel = $derived(chanSel.filter((s) => channels.includes(s)));
  const visible = $derived(
    effectiveSel.length === 0 ? shown : shown.filter((c) => effectiveSel.includes(c.channel)),
  );
  function clickChannel(ch: string) {
    if (channels.length < 2) return;
    if (channels.length === 2) {
      chanSel = chanSel.includes(ch) ? [] : [ch];
    } else {
      chanSel = chanSel.includes(ch) ? chanSel.filter((s) => s !== ch) : [...chanSel, ch];
    }
  }

  // ─── Thread view ───
  let selected = $state<RecentConversation | null>(null);
  let thread = $state<OmnichatThreadMessage[]>([]);
  let threadLoading = $state(false);
  let draft = $state('');
  let sendSeq = 0;
  let threadEl = $state<HTMLDivElement | null>(null);
  let messageRefresh: ReturnType<typeof watchMessageChanges> | undefined;

  $effect.pre(() => {
    const nextOrgId = orgId;
    const nextViewerId = viewerId;
    untrack(() => {
      if (scope.orgId === nextOrgId && scope.viewerId === nextViewerId) return;
      scope = cacheFor(nextOrgId, nextViewerId);
      convos = scope.convos;
      loaded = scope.loaded;
      hasMore = scope.hasMore;
      loadingMore = false;
      chanSel = [];
      offChannels = [];
      selected = null;
      thread = [];
      threadLoading = false;
      draft = '';
    });
  });

  async function refresh() {
    const cache = scope;
    if (!cache.orgId || !isCurrent(cache)) return;
    const visible = visibilityGuard();
    const requestId = cache.requests.begin('conversations');
    try {
      const res = await fetch(`/api/messages?view=conversations&limit=${PAGE}`, FRESH_READ);
      if (res.status === 403) denyRead(cache);
      if (!res.ok) return;
      const page = ((await res.json()).conversations ?? []) as RecentConversation[];
      if (!isCurrent(cache) || !visible() || !cache.requests.isLatest('conversations', requestId))
        return;
      // Replace the first page, keep any load-more tail (deduped — a thread that
      // moved up into page 1 is dropped from the tail).
      const tail = convos
        .slice(PAGE)
        .filter((c) => !page.some((p) => threadKey(p) === threadKey(c)));
      convos = [...page, ...tail].filter((row) => !hiddenChannels.includes(row.channel));
      loaded = true;
      if (tail.length === 0) hasMore = page.length === PAGE;
      cache.convos = convos;
      cache.loaded = true;
      cache.hasMore = hasMore;
    } catch {
      /* transient — keep the last good list */
    } finally {
      cache.requests.finish('conversations', requestId);
    }
  }

  async function loadMore() {
    const cache = scope;
    if (!cache.orgId || !isCurrent(cache) || loadingMore) return;
    loadingMore = true;
    const visible = visibilityGuard();
    try {
      // The server paginates over the list without switched-off channels; a retained
      // WhatsApp tail must not push the offset past unseen rows of other channels.
      const res = await fetch(
        `/api/messages?view=conversations&limit=${PAGE}&offset=${shown.length}`,
      );
      if (res.status === 403) denyRead(cache);
      if (!res.ok) return;
      const page = ((await res.json()).conversations ?? []) as RecentConversation[];
      if (!isCurrent(cache) || !visible()) return;
      const fresh = page.filter(
        (p) =>
          !hiddenChannels.includes(p.channel) && !convos.some((c) => threadKey(c) === threadKey(p)),
      );
      convos = [...convos, ...fresh];
      hasMore = page.length === PAGE;
      cache.convos = convos;
      cache.hasMore = hasMore;
    } catch {
      /* transient */
    } finally {
      if (isCurrent(cache)) loadingMore = false;
    }
  }

  async function refreshThread(c: RecentConversation) {
    const cache = scope;
    if (!cache.orgId || !isCurrent(cache)) return;
    const key = threadKey(c);
    const visible = visibilityGuard();
    const requestId = cache.requests.begin(key);
    try {
      const q = new URLSearchParams({
        view: 'thread',
        channel: c.channel,
        chatId: c.chatId,
        limit: '60',
      });
      const res = await fetch(`/api/messages?${q}`, FRESH_READ);
      if (res.status === 403) denyRead(cache);
      if (await pluginOff(res)) {
        if (visible() && cache.requests.isLatest(key, requestId)) channelOff(cache, c.channel);
        return;
      }
      if (!res.ok) return;
      const rows = ((await res.json()).messages ?? []) as OmnichatThreadMessage[];
      const asc = rows.slice().reverse();
      if (!isCurrent(cache) || !cache.requests.isLatest(key, requestId)) return;
      if (!visible() || hiddenChannels.includes(c.channel)) return;

      // Merge against this conversation's cache, never whichever thread happens
      // to be visible after navigation while the request was in flight.
      const merged = mergeServerThread(asc, cache.threads.get(key) ?? []);
      cache.threads.set(key, merged);
      if (selected && threadKey(selected) === key) {
        thread = merged;
      }
    } catch {
      /* transient — keep the last good thread */
    } finally {
      // An older request must not clear the spinner for a newer request, and a
      // response for the previous conversation must not clear the current one.
      if (
        cache.requests.finish(key, requestId) &&
        isCurrent(cache) &&
        selected &&
        threadKey(selected) === key
      ) {
        threadLoading = false;
      }
    }
  }

  function openThread(c: RecentConversation) {
    selected = c;
    thread = scope.threads.get(threadKey(c)) ?? [];
    threadLoading = thread.length === 0;
    messageRefresh?.setFallbackMs(THREAD_POLL_MS, THREAD_LIVE_RECHECK_MS);
    void refreshThread(c);
  }

  async function pluginOff(res: Response) {
    if (res.status !== 404) return false;
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
    return body?.code === 'plugin_disabled';
  }

  // A thread read or reply answered 404 plugin_disabled: the channel is switched off for the
  // organisation. Its open thread, composer, draft and cached bubbles go now, without waiting
  // for a focus recheck; the layout reload then carries the switch to the rest of the Hub.
  function purgeChannel(channel: string) {
    convos = convos.filter((row) => row.channel !== channel);
    scope.convos = convos;
    for (const key of scope.threads.keys())
      if (key.startsWith(`${channel}:`)) scope.threads.delete(key);
    if (selected?.channel === channel) {
      thread = [];
      threadLoading = false;
      backToList();
    }
  }

  function channelOff(cache: typeof initialCache, channel: string) {
    if (!isCurrent(cache) || offChannels.includes(channel)) return;
    visibilityGeneration++;
    offChannels = [...offChannels, channel];
    purgeChannel(channel);
    void invalidate('app:plugins');
  }

  // The switch flipped (this tab's toggle or a focus recheck): an open WhatsApp thread and its
  // draft close, and the list reloads either way so a re-enabled WhatsApp comes back.
  let previousSwitch: string | undefined;
  $effect(() => {
    const on = whatsappOn();
    const key = JSON.stringify([switchGatewayId, on]);
    untrack(() => {
      if (previousSwitch === key) return;
      const initialized = previousSwitch !== undefined;
      previousSwitch = key;
      visibilityGeneration++;
      offChannels = [];
      if (!on) purgeChannel('whatsapp');
      if (initialized) void refresh();
    });
  });

  function backToList() {
    selected = null;
    draft = '';
    messageRefresh?.setFallbackMs(LIST_POLL_MS);
    void refresh();
  }

  async function sendReply() {
    const cache = scope;
    const c = selected;
    const text = draft.trim();
    if (!cache.orgId || !isCurrent(cache) || !c || !text) return;
    const key = threadKey(c);
    const visible = visibilityGuard();
    const clientId = `omni-send:${c.chatId}:${Date.now()}-${sendSeq++}`;
    const bubble: OmnichatThreadMessage = {
      clientId,
      direction: 'outbound',
      content: text,
      senderName: null,
      occurredAt: new Date().toISOString(),
      pending: true,
    };
    const optimistic = [...(cache.threads.get(key) ?? thread), bubble];
    cache.threads.set(key, optimistic);
    thread = optimistic;
    draft = '';
    try {
      const res = await fetch('/api/messages/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: c.channel, chatId: c.chatId, text, clientId }),
      });
      if (await pluginOff(res)) {
        if (visible()) channelOff(cache, c.channel);
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      if (!isCurrent(cache) || hiddenChannels.includes(c.channel)) return;
      const settled = settleOptimisticMessage(
        cache.threads.get(key) ?? optimistic,
        clientId,
        false,
      );
      cache.threads.set(key, settled);
      if (selected && threadKey(selected) === key) thread = settled;
      void refresh();
    } catch {
      if (!isCurrent(cache) || hiddenChannels.includes(c.channel)) return;
      const settled = settleOptimisticMessage(cache.threads.get(key) ?? optimistic, clientId, true);
      cache.threads.set(key, settled);
      if (selected && threadKey(selected) === key) thread = settled;
    }
  }

  $effect(() => {
    const activeOrg = orgId;
    if (!admitted || !activeOrg || rail || !notesState.open) return;
    const watcher = watchMessageChanges({
      orgId: activeOrg,
      profileId: page.data.user?.supabaseId,
      fallbackMs: untrack(() => (selected ? THREAD_POLL_MS : LIST_POLL_MS)),
      liveMs: untrack(() => (selected ? THREAD_LIVE_RECHECK_MS : undefined)),
      refresh: () => (selected ? refreshThread(selected) : refresh()),
    });
    messageRefresh = watcher;
    return () => {
      watcher.stop();
      messageRefresh = undefined;
    };
  });

  // Pin the thread scroll to the newest message.
  $effect(() => {
    void thread.length;
    if (threadEl) threadEl.scrollTop = threadEl.scrollHeight;
  });

  function displayName(c: RecentConversation): string {
    return c.senderName || c.senderHandle || c.chatId;
  }

  // Draggable context payload: dropping a chat on the ChatInput folds this
  // block into the prompt (same contract as notes/events/emails).
  function chatDragStart(e: DragEvent, c: RecentConversation) {
    const name = displayName(c);
    const when = c.occurredAt ? new Date(c.occurredAt).toISOString() : '?';
    setDragContext(e, {
      kind: 'chat',
      channel: c.channel,
      label: `${name} · ${c.channel}`,
      text: [
        `Conversation on ${c.channel} with ${name}${c.isGroup ? ' (group)' : ''}`,
        `chat id: ${c.chatId}`,
        `last message (${c.direction === 'outbound' ? 'sent' : 'received'} ${when}): ${c.content ?? ''}`,
      ].join('\n'),
    });
  }
</script>

{#if admitted && rail}
  <aside class="omni-panel collapsed" aria-label={m.omni_ariaLabel()}>
    <Button type="button" class="omni-rail" onclick={togglePanel} aria-label={m.omni_openPanel()}>
      <span class="rail-icon"><MessagesSquare size={iconSizes.md} /></span>
      <span class="rail-label">{m.omni_panelTitle()}</span>
    </Button>
  </aside>
{:else if admitted}
  <aside class="omni-panel" aria-label={m.omni_ariaLabel()}>
    <header class="panel-head">
      {#if selected}
        <div class="head-title thread-head">
          <Button type="button" class="back-btn" aria-label={m.common_back()} onclick={backToList}>
            <ChevronLeft size={iconSizes.md} />
          </Button>
          <span class="thread-name">{displayName(selected)}</span>
          <span class="row-chan" title={selected.channel}>
            <ChannelBrandIcon channel={selected.channel} size={iconSizes.sm} />
          </span>
        </div>
      {:else}
        <div class="head-title">
          <MessagesSquare size={iconSizes.md} />
          <span>{m.omni_panelTitle()}</span>
        </div>
        {#if canOpenWhatsApp}
          <a class="open-wa t-caption" href="/channels/whatsapp" data-testid="omni-open-whatsapp">
            {m.omni_openWhatsApp()}
          </a>
        {/if}
        {#if channels.length > 0}
          <div class="chan-filter">
            {#each channels as ch (ch)}
              {#if channels.length === 1}
                <span class="chan-ic" title={ch}>
                  <ChannelBrandIcon channel={ch} size={iconSizes.sm} />
                </span>
              {:else}
                <Button
                  type="button"
                  class="chan-btn {effectiveSel.includes(ch) ? 'on' : ''}"
                  aria-pressed={effectiveSel.includes(ch)}
                  aria-label={ch}
                  title={ch}
                  onclick={() => clickChannel(ch)}
                >
                  <ChannelBrandIcon channel={ch} size={iconSizes.sm} />
                </Button>
              {/if}
            {/each}
          </div>
        {/if}
      {/if}
    </header>

    {#if selected}
      <div class="thread" bind:this={threadEl}>
        {#if threadLoading && thread.length === 0}
          <div class="thread-loading"><Spinner /></div>
        {/if}
        {#each thread as msg (msg.clientId)}
          <div class="bubble-row" class:outbound={msg.direction === 'outbound'}>
            <div
              class="bubble"
              class:outbound={msg.direction === 'outbound'}
              class:pending={msg.pending}
              class:failed={msg.failed}
            >
              {#if selected.isGroup && msg.direction === 'inbound' && msg.senderName}
                <span class="bubble-sender">{msg.senderName}</span>
              {/if}
              {#if msg.content?.trim()}
                <span class="bubble-text">{msg.content}</span>
              {:else}
                <!-- Media/attachment rows arrive with empty content (IG polling
                     can't fetch the payload) — label them instead of a blank bubble. -->
                <span class="bubble-media">
                  <Paperclip size={iconSizes.xs} />
                  {m.omni_attachment()}
                </span>
              {/if}
              <span class="bubble-when">
                {#if msg.failed}{m.omni_sendFailed()}{:else if msg.occurredAt}{fmtTimeAgo(
                    Date.parse(msg.occurredAt),
                  )}{/if}
              </span>
            </div>
          </div>
        {/each}
      </div>
      <div class="reply-row">
        <input
          type="text"
          class="reply-input"
          placeholder={m.chat_reply()}
          bind:value={draft}
          onkeydown={(e) => {
            if (e.key === 'Enter') void sendReply();
          }}
          aria-label={m.chat_reply()}
        />
        <Button
          type="button"
          class="reply-send"
          aria-label={m.chat_send()}
          disabled={!draft.trim()}
          onclick={() => void sendReply()}
        >
          <SendHorizontal size={iconSizes.sm} />
        </Button>
      </div>
    {:else}
      <div class="rows" role="list">
        {#if loaded && shown.length === 0}
          <EmptyState title={m.omni_empty()} icon={MessagesSquare} compact />
        {/if}
        {#each visible as c (`${c.channel}:${c.chatId}`)}
          <div
            class="row"
            role="button"
            tabindex="0"
            draggable="true"
            ondragstart={(e) => chatDragStart(e, c)}
            onclick={() => openThread(c)}
            {...buttonKeys()}
            title={m.note_dragIntoChat()}
          >
            <span class="grip" aria-hidden="true"><GripVertical size={iconSizes.xs} /></span>
            <div class="row-main">
              <div class="row-top">
                <span class="row-chan" title={c.channel} aria-hidden="true">
                  <ChannelBrandIcon channel={c.channel} size={iconSizes.xs} />
                </span>
                <span class="name">{displayName(c)}</span>
                {#if c.isGroup}<span class="group-ic" aria-hidden="true"
                    ><Users size={iconSizes.xs} /></span
                  >{/if}
                <span class="when">{c.occurredAt ? fmtTimeAgo(c.occurredAt) : ''}</span>
              </div>
              <div class="row-bottom">
                <span class="snippet" class:outbound={c.direction === 'outbound'}>
                  {#if c.direction === 'outbound'}↩{/if}
                  {c.content ?? ''}
                </span>
              </div>
            </div>
          </div>
        {/each}
        {#if hasMore && convos.length > 0}
          <Button
            type="button"
            class="load-more"
            disabled={loadingMore}
            onclick={() => void loadMore()}
          >
            {#if loadingMore}<Spinner />{:else}{m.omni_loadMore()}{/if}
          </Button>
        {/if}
      </div>
    {/if}

    <!-- Bottom-most dock section owns the collapse control (notes' own footer
         is hidden by the page when omnichat is visible below it). -->
    <footer class="panel-foot">
      <Button
        type="button"
        class="omni-collapse-row"
        onclick={togglePanel}
        aria-label={m.note_collapsePanel()}
      >
        <PanelRightClose size={iconSizes.md} />
        <span>{m.note_collapse()}</span>
      </Button>
    </footer>
  </aside>
{/if}

<style>
  .omni-panel {
    position: relative;
    width: 320px;
    flex-shrink: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--color-bg);
    border-left: 1px solid var(--color-border);
  }
  .omni-panel.collapsed {
    width: 46px;
    flex: 1;
  }

  .panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-3) var(--space-3) var(--space-2);
    flex-shrink: 0;
  }
  .head-title {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    font-size: var(--font-size-body);
    font-weight: 600;
    color: color-mix(in srgb, var(--color-foreground) 85%, transparent);
  }
  .head-title :global(svg) {
    color: var(--color-link);
  }
  .thread-head {
    flex: 1;
  }
  .omni-panel :global(.back-btn) {
    flex-shrink: 0;
    display: inline-flex;
    padding: var(--space-0-5);
    border-radius: var(--radius-md);
    cursor: pointer;
    background: transparent;
    border: none;
    color: color-mix(in srgb, var(--color-foreground) 55%, transparent);
  }
  .omni-panel :global(.back-btn):hover {
    color: var(--color-foreground);
    background: color-mix(in srgb, var(--color-foreground) 5%, transparent);
  }
  .thread-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Subtle gray brand mark: rows, thread header. */
  .row-chan {
    flex-shrink: 0;
    display: inline-flex;
    color: color-mix(in srgb, var(--color-foreground) 35%, transparent);
  }

  /* Header channel filter icons. */
  .open-wa {
    margin-inline-start: auto;
    margin-inline-end: var(--space-2);
    color: var(--color-accent);
    text-decoration: none;
    white-space: nowrap;
  }
  .open-wa:hover {
    text-decoration: underline;
  }
  .chan-filter {
    display: flex;
    align-items: center;
    gap: var(--space-0-5);
    flex-shrink: 0;
  }
  .chan-ic {
    display: inline-flex;
    color: color-mix(in srgb, var(--color-foreground) 35%, transparent);
  }
  .omni-panel :global(.chan-btn) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--control-height-xs);
    height: var(--control-height-xs);
    padding: 0;
    border: none;
    border-radius: var(--radius-md);
    background: transparent;
    cursor: pointer;
    color: color-mix(in srgb, var(--color-foreground) 35%, transparent);
    transition:
      color var(--duration-fast) ease,
      background var(--duration-fast) ease;
  }
  .omni-panel :global(.chan-btn):hover {
    color: color-mix(in srgb, var(--color-foreground) 65%, transparent);
    background: color-mix(in srgb, var(--color-foreground) 5%, transparent);
  }
  .omni-panel :global(.chan-btn.on) {
    color: var(--color-link);
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  }

  /* ─── Thread view ─── */
  .thread {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    scrollbar-width: thin;
    padding: var(--space-1) var(--space-2) var(--space-2);
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .thread-loading {
    display: flex;
    justify-content: center;
    padding: var(--space-6) 0;
  }
  .bubble-row {
    display: flex;
    justify-content: flex-start;
  }
  .bubble-row.outbound {
    justify-content: flex-end;
  }
  .bubble {
    max-width: 85%;
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, var(--color-foreground) 5%, transparent);
    font-size: var(--font-size-caption);
    color: color-mix(in srgb, var(--color-foreground) 88%, transparent);
  }
  .bubble.outbound {
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  }
  .bubble.pending {
    opacity: 0.6;
  }
  .bubble.failed {
    border: 1px solid var(--color-danger-border);
    background: var(--color-danger-surface);
  }
  .bubble-sender {
    font-size: var(--font-size-telemetry);
    font-weight: 600;
    color: color-mix(in srgb, var(--color-accent) 85%, transparent);
  }
  .bubble-text {
    white-space: pre-wrap;
    word-break: break-word;
    line-height: 1.4;
  }
  .bubble-media {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-style: italic;
    color: color-mix(in srgb, var(--color-foreground) 45%, transparent);
  }
  .bubble-when {
    align-self: flex-end;
    font-size: var(--font-size-telemetry);
    color: color-mix(in srgb, var(--color-foreground) 40%, transparent);
  }
  .bubble.failed .bubble-when {
    color: var(--color-danger-fg);
  }

  .reply-row {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-2);
    border-top: 1px solid var(--color-border);
  }
  .reply-input {
    flex: 1;
    min-width: 0;
    height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, var(--color-foreground) 3%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-foreground) 10%, transparent);
    color: color-mix(in srgb, var(--color-foreground) 90%, transparent);
    font-size: var(--font-size-caption);
    font-family: inherit;
    outline: none;
  }
  .reply-input:focus {
    border-color: color-mix(in srgb, var(--color-focus-ring) 50%, transparent);
  }
  .reply-input::placeholder {
    color: color-mix(in srgb, var(--color-foreground) 30%, transparent);
  }
  .omni-panel :global(.reply-send) {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--control-height-sm);
    height: var(--control-height-sm);
    border-radius: var(--radius-lg);
    cursor: pointer;
    border: none;
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  .omni-panel :global(.reply-send):disabled {
    opacity: 0.4;
    cursor: default;
  }

  /* ─── Conversation list ─── */
  .rows {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    scrollbar-width: thin;
    padding: var(--space-0-5) var(--space-2) var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
  }

  .row {
    display: flex;
    align-items: flex-start;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-1);
    border-radius: var(--radius-lg);
    cursor: pointer;
    transition: background var(--duration-fast) ease;
  }
  .row:hover {
    background: color-mix(in srgb, var(--color-foreground) 4%, transparent);
  }
  .grip {
    flex-shrink: 0;
    display: inline-flex;
    margin-top: var(--space-0-5);
    cursor: grab;
    color: color-mix(in srgb, var(--color-foreground) 22%, transparent);
  }
  .grip:active {
    cursor: grabbing;
  }
  .row:hover .grip {
    color: color-mix(in srgb, var(--color-foreground) 55%, transparent);
  }

  .row-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
  }
  .row-top {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--font-size-caption);
    font-weight: 600;
    color: color-mix(in srgb, var(--color-foreground) 90%, transparent);
  }
  .group-ic {
    flex-shrink: 0;
    display: inline-flex;
    color: color-mix(in srgb, var(--color-foreground) 45%, transparent);
  }
  .when {
    flex-shrink: 0;
    font-size: var(--font-size-telemetry);
    font-variant-numeric: tabular-nums;
    color: color-mix(in srgb, var(--color-foreground) 40%, transparent);
  }
  .row-bottom {
    display: flex;
    align-items: baseline;
    gap: var(--space-1);
  }
  .snippet {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--font-size-caption);
    color: color-mix(in srgb, var(--color-foreground) 55%, transparent);
  }
  .snippet.outbound {
    color: color-mix(in srgb, var(--color-foreground) 40%, transparent);
  }

  .omni-panel :global(.load-more) {
    flex-shrink: 0;
    margin-top: var(--space-1);
    height: var(--control-height-sm);
    border: none;
    border-radius: var(--radius-lg);
    cursor: pointer;
    background: color-mix(in srgb, var(--color-foreground) 4%, transparent);
    color: color-mix(in srgb, var(--color-foreground) 60%, transparent);
    font-size: var(--font-size-caption);
    font-family: inherit;
  }
  .omni-panel :global(.load-more):hover {
    background: color-mix(in srgb, var(--color-foreground) 7%, transparent);
    color: var(--color-foreground);
  }

  /* Bottom collapse control + collapsed rail mirror NotesPanel's idiom. */
  .panel-foot {
    flex-shrink: 0;
    padding: var(--space-2);
    border-top: 1px solid var(--color-border);
  }
  .omni-panel :global(.omni-collapse-row) {
    width: 100%;
    height: var(--control-height-lg);
    padding: 0 var(--space-3);
    border-radius: var(--radius-md);
    font-size: var(--font-size-caption);
    font-weight: 500;
    cursor: pointer;
    background: transparent;
    border: none;
    color: var(--color-muted);
    font-family: inherit;
    transition:
      color var(--duration-fast) ease,
      background var(--duration-fast) ease;
  }
  .omni-panel :global(.omni-collapse-row > span) {
    gap: var(--space-3);
  }
  .omni-panel :global(.omni-collapse-row):hover {
    color: var(--color-foreground);
    background: color-mix(in srgb, var(--color-foreground) 5%, transparent);
  }

  .omni-panel :global(.omni-rail) {
    flex: 1;
    min-height: 0;
    width: 100%;
    padding: var(--space-12) 0 var(--space-4);
    cursor: pointer;
    background: transparent;
    border: none;
    color: var(--color-muted);
    transition:
      color var(--duration-fast) ease,
      background var(--duration-fast) ease;
  }
  .omni-panel :global(.omni-rail > span) {
    flex-direction: column;
    align-items: center;
    gap: var(--space-3);
  }
  .omni-panel :global(.omni-rail):hover {
    color: var(--color-foreground);
    background: color-mix(in srgb, var(--color-foreground) 4%, transparent);
  }
  .rail-icon {
    display: inline-flex;
    color: var(--color-link);
  }
  .rail-label {
    writing-mode: vertical-rl;
    text-orientation: mixed;
    font-size: var(--font-size-caption);
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--color-muted-foreground);
  }
</style>
