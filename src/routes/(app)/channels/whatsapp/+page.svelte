<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { page } from '$app/state';
  import { invalidateAll, replaceState } from '$app/navigation';
  import { ArrowLeft, MessageSquarePlus } from 'lucide-svelte';
  import { Input, Select } from '@minion-stack/ui';
  import { Button, EmptyState, Modal, PageHeader, Spinner, iconSizes } from '$lib/components/ui';
  import { PageBody, PageShell } from '$lib/components/ui/foundations';
  import ChannelBrandIcon from '$lib/components/channels/ChannelBrandIcon.svelte';
  import ConversationThread from '$lib/components/conversation/ConversationThread.svelte';
  import { canAct, canViewPath } from '$lib/access/can.svelte';
  import { watchMessageChanges } from '$lib/realtime/message-refresh';
  import { fmtTimeAgo, formatTime } from '$lib/utils/format';
  import * as m from '$lib/paraglide/messages';
  import type { WhatsAppAccount } from '$server/services/crm-channels.service';
  import type { ScopedConversation } from '$server/services/messages.service';
  import { parseWhatsAppRecipient } from '$lib/whatsapp/recipient';
  import { SendController } from './send-controller.svelte';
  import { mergePageThread, type ServerThreadRow } from './thread-merge';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const PAGE = 25;
  const NO_CACHE = { headers: { 'cache-control': 'no-cache' } };
  const DIAGNOSTICS = '/channels/whatsapp/diagnostics';

  const gateway = $derived(data.gateway);
  const canSendRole = $derived(canAct('crm', 'edit'));
  const canDiagnostics = $derived(canViewPath(DIAGNOSTICS));
  const orgId = $derived((page.data.activeOrgId as string | undefined) ?? null);
  const profileId = $derived(page.data.user?.supabaseId as string | undefined);

  // ─── Account set (FR-03) ───
  let accounts = $state<WhatsAppAccount[]>([]);
  let catalog = $state<'ok' | 'unavailable'>('ok');
  let accountsLoaded = $state(false);
  // svelte-ignore state_referenced_locally
  let filter = $state<string>(data.selection.accountId ?? '');

  // ─── List ───
  let conversations = $state<ScopedConversation[]>([]);
  let listLoaded = $state(false);
  let hasMore = $state(false);
  let loadingMore = $state(false);
  let listSeq = 0;
  let accountsSeq = 0;

  // ─── Thread ───
  type Selection = { accountId: string; chatId: string; to?: string };
  // svelte-ignore state_referenced_locally
  let selected = $state<Selection | null>(
    data.selection.accountId && data.selection.chatId
      ? { accountId: data.selection.accountId, chatId: data.selection.chatId }
      : null,
  );
  const threads = new SvelteMap<string, ServerThreadRow[]>();
  let threadSeq = 0;
  /** Off: the organisation switched WhatsApp off; reads wait for the reload. */
  let off = false;
  /** Every answer already in flight becomes stale. */
  function retire() {
    listSeq++;
    threadSeq++;
    accountsSeq++;
  }
  const keyOf = (s: Pick<Selection, 'accountId' | 'chatId'>) => `${s.accountId}|${s.chatId}`;

  /** The composer text, kept here so a gateway-changed reload does not lose it. */
  let draft = $state('');

  // ─── Live status (FR-08) ───
  let live = $state(false);
  let wasLive = $state(false);
  let refreshFailedAt = $state<number | null>(null);
  let lastGoodAt = $state<number | null>(null);

  // m4: reads and sends carry the build channel this page rendered with; a 409 means
  // another tab moved the browser-wide pick, so the page says so and reloads its data.
  let gatewayChanged = $state(false);
  class Reloading extends Error {}
  let reloading = false;
  function onGatewayChanged() {
    gatewayChanged = true;
    if (reloading) return; // one reload per change, however many reads were in flight
    reloading = true;
    retire(); // the old channel's answers still in flight never refill the page
    accounts = [];
    accountsLoaded = false;
    conversations = [];
    listLoaded = false;
    threads.clear();
    // The selection and the draft stay: loadAccounts drops them only when the account
    // is not on the new gateway (review r2).
    void invalidateAll().finally(() => (reloading = false));
  }
  // Owner rule (spec 168): with WhatsApp switched off for the organisation the page shows
  // no chats or composer. A read or send answering plugin_disabled empties the page and
  // reloads it; the load then answers 404.
  function onPluginOff() {
    sender.close(); // no timer re-arms and no settle refresh after Off
    off = true; // no new reads until the reload keeps the page
    retire(); // answers already in flight are stale: they never refill the page
    accounts = [];
    conversations = [];
    threads.clear();
    selected = null;
    draft = '';
    if (reloading) return;
    reloading = true;
    void invalidateAll().finally(() => {
      reloading = false;
      if (destroyed) return;
      off = false; // the reload kept the page: the switch is on again
      sender.reopen();
    });
  }
  const FAILURE_NOTES: Record<string, () => string> = {
    no_listener: m.waChat_failNotLinked,
    account_not_usable: m.waChat_failNotLinked,
    plugin_disabled: m.waChat_failPluginOff,
    gateway_changed: m.waChat_gatewayChanged,
    invalid_recipient: m.waChat_numberError,
  };

  const sender = new SendController({
    fetch: (...args) => fetch(...args),
    origin: () =>
      data.gateway ? { buildChannel: data.channel, gatewayId: data.gateway.id } : null,
    onGatewayChanged,
    onPluginOff,
    noteFor: (failure) => FAILURE_NOTES[failure]?.() ?? null,
    onSettled: () => void refreshAll(true),
    onPoll: () => {
      if (selected) void loadThread(selected, true);
    },
  });
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
    sender.close();
    retire();
  });

  const selectedAccount = $derived(
    selected ? (accounts.find((a) => a.accountId === selected!.accountId) ?? null) : null,
  );
  const filterAccount = $derived(accounts.find((a) => a.accountId === filter) ?? null);
  const canSend = $derived(canSendRole && catalog === 'ok' && selectedAccount !== null);
  const threadMessages = $derived(
    selected
      ? mergePageThread(
          threads.get(keyOf(selected)) ?? [],
          sender.bubblesFor(selected.accountId, selected.chatId),
        )
      : [],
  );

  const banner = $derived.by(() => {
    if (gatewayChanged) return { tone: 'warning', text: m.waChat_gatewayChanged() };
    const account = selectedAccount ?? filterAccount;
    if (account?.linked === false) return { tone: 'warning', text: m.waChat_accountNotLinked() };
    if (refreshFailedAt !== null && lastGoodAt !== null)
      return { tone: 'warning', text: m.waChat_lastUpdated({ time: formatTime(lastGoodAt) }) };
    if (!profileId) return { tone: 'neutral', text: m.waChat_polling() };
    if (live) return { tone: 'success', text: m.waChat_live() };
    if (wasLive) return { tone: 'warning', text: m.waChat_reconnecting() };
    return { tone: 'neutral', text: m.waChat_polling() };
  });

  function accountOption(a: WhatsAppAccount): string {
    const flags = [
      a.personal ? m.waChat_yours() : '',
      a.receiveOnly ? m.waChat_receiveOnlyShort() : '',
    ]
      .filter(Boolean)
      .join(', ');
    return `${a.label} ${a.masked}${flags ? ` (${flags})` : ''}`;
  }
  const accountOptions = $derived([
    { value: '', label: m.waChat_allAccounts() },
    ...accounts.map((a) => ({ value: a.accountId, label: accountOption(a) })),
  ]);

  function syncUrl() {
    const url = new URL(page.url);
    url.searchParams.delete('account');
    url.searchParams.delete('chat');
    const account = selected?.accountId ?? filter;
    if (account) url.searchParams.set('account', account);
    if (selected && !selected.to) url.searchParams.set('chat', selected.chatId);
    replaceState(url, page.state);
  }

  /**
   * One read. `current` is the caller's generation: a superseded, Off or torn-down read
   * answers null and never acts, not even on a control status (item 118 review).
   */
  async function getJson(
    url: string,
    fresh: boolean,
    current: () => boolean,
  ): Promise<Record<string, unknown> | null> {
    const live = () => !destroyed && !off && current();
    if (!live()) return null;
    const res = await fetch(`${url}&buildChannel=${data.channel}`, fresh ? NO_CACHE : undefined);
    if (!live()) return null;
    if (res.status === 409) {
      onGatewayChanged();
      throw new Reloading();
    }
    if (res.status === 404) {
      const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
      if (!live()) return null;
      if (body?.code === 'plugin_disabled') {
        onPluginOff();
        throw new Reloading();
      }
    }
    if (!res.ok) throw new Error(`GET ${res.status}`);
    const body = (await res.json()) as Record<string, unknown>;
    return live() ? body : null;
  }

  /** True when this answer was committed; false when a newer generation retired it. */
  async function loadAccounts(fresh = false): Promise<boolean> {
    const seq = ++accountsSeq;
    const body = await getJson(
      '/api/messages?view=accounts&channel=whatsapp',
      fresh,
      () => seq === accountsSeq,
    );
    if (!body) return false;
    accounts = (body.accounts as WhatsAppAccount[]) ?? [];
    catalog = body.catalog === 'unavailable' ? 'unavailable' : 'ok';
    accountsLoaded = true;
    // A selection outside the set is dropped silently (plan, "URL").
    const usable = new Set(accounts.map((a) => a.accountId));
    if (filter && !usable.has(filter)) filter = '';
    if (selected && !usable.has(selected.accountId)) {
      selected = null;
      draft = ''; // never carry a reply over to another account's chat
    }
    return true;
  }

  function listUrl(limit: number, offset: number) {
    const q = new URLSearchParams({
      view: 'conversations',
      scope: 'whatsapp',
      limit: String(limit),
      offset: String(offset),
    });
    if (filter) q.set('accountId', filter);
    return `/api/messages?${q}`;
  }

  /** Reload the list from the top, keeping as many rows as are shown (max 100). */
  async function loadList(fresh = false) {
    const seq = ++listSeq;
    const limit = Math.min(100, Math.max(PAGE, conversations.length));
    const body = await getJson(listUrl(limit, 0), fresh, () => seq === listSeq);
    if (!body) return; // T-L6: an older scope's answer
    const rows = (body.conversations as ScopedConversation[]) ?? [];
    conversations = rows;
    hasMore = rows.length === limit;
    listLoaded = true;
  }

  async function loadMore() {
    if (loadingMore) return;
    loadingMore = true;
    const seq = listSeq;
    try {
      const body = await getJson(listUrl(PAGE, conversations.length), false, () => seq === listSeq);
      if (!body) return;
      const rows = (body.conversations as ScopedConversation[]) ?? [];
      const seen = new Set(conversations.map((c) => keyOf(c)));
      conversations = [...conversations, ...rows.filter((r) => !seen.has(keyOf(r)))];
      hasMore = rows.length === PAGE;
    } finally {
      loadingMore = false;
    }
  }

  async function loadThread(sel: Selection, fresh = false) {
    if (sel.to && !threads.has(keyOf(sel)) && !fresh) return;
    const seq = ++threadSeq;
    const q = new URLSearchParams({
      view: 'thread',
      scope: 'whatsapp',
      accountId: sel.accountId,
      chatId: sel.chatId,
    });
    const body = await getJson(`/api/messages?${q}`, fresh, () => seq === threadSeq);
    if (!body) return;
    threads.set(keyOf(sel), (body.messages as ServerThreadRow[]) ?? []);
  }

  async function refreshAll(fresh: boolean) {
    await Promise.all([loadList(fresh), selected ? loadThread(selected, fresh) : undefined]);
    refreshFailedAt = null;
    lastGoodAt = Date.now();
  }

  function openChat(c: Pick<Selection, 'accountId' | 'chatId'>) {
    gatewayChanged = false;
    selected = { accountId: c.accountId, chatId: c.chatId };
    syncUrl();
    void loadThread(selected).catch(() => undefined);
  }

  function changeFilter(next: string) {
    gatewayChanged = false;
    filter = next;
    selected = null;
    draft = '';
    conversations = [];
    listLoaded = false;
    syncUrl();
    void loadList().catch(() => undefined);
  }

  function onsend(text: string) {
    if (!selected) return;
    const hasRows = (threads.get(keyOf(selected))?.length ?? 0) > 0;
    if (selected.to && !hasRows)
      sender.send({ accountId: selected.accountId, to: selected.to }, text);
    else sender.send({ accountId: selected.accountId, chatId: selected.chatId }, text);
  }

  // ─── New chat (FR-09) ───
  let newOpen = $state(false);
  let newNumber = $state('');
  let newFrom = $state('');
  let newError = $state<string | undefined>(undefined);
  const sendableAccounts = $derived(accounts);

  function openNewChat() {
    newNumber = '';
    newError = undefined;
    newFrom =
      filter ||
      (sendableAccounts.length === 1 ? sendableAccounts[0].accountId : (selected?.accountId ?? ''));
    newOpen = true;
  }

  function submitNewChat(event: Event) {
    event.preventDefault();
    // M3: the same rule as the server; `+44 (0)7700…` or trailing words are refused.
    const chatId = parseWhatsAppRecipient(newNumber);
    if (!chatId) {
      newError = m.waChat_numberError();
      return;
    }
    if (!newFrom) return;
    newOpen = false;
    const existing = conversations.find((c) => c.accountId === newFrom && c.chatId === chatId);
    if (existing) {
      openChat(existing);
      return;
    }
    selected = { accountId: newFrom, chatId, to: chatId };
    syncUrl();
  }

  // ─── Lifecycle: data when there is a gateway; one watcher for the page ───
  $effect(() => {
    if (!gateway) return; // SC-01e: no gateway, no data query
    void data.channel; // m4: a reload onto the other build channel refills the page
    untrack(() => {
      void loadAccounts()
        .then(async (committed) => {
          if (!committed) return; // retired: Off, teardown or a newer load owns the page
          await Promise.all([loadList(), selected ? loadThread(selected) : undefined]);
          lastGoodAt = Date.now();
        })
        .catch((e) => {
          if (e instanceof Reloading) return; // the reload refills the page
          accountsLoaded = true;
          listLoaded = true;
        });
    });
  });

  $effect(() => {
    if (!gateway || !orgId) return;
    const watcher = watchMessageChanges({
      orgId,
      profileId,
      fallbackMs: 15_000,
      refresh: () => refreshAll(true),
      onStatus: (isLive) => {
        live = isLive;
        if (isLive) wasLive = true;
      },
      onRefreshError: () => (refreshFailedAt = Date.now()),
    });
    return () => watcher.stop();
  });

  function displayName(c: ScopedConversation): string {
    return c.senderName || c.senderHandle || c.chatId;
  }
</script>

<PageShell archetype="master-detail" scroll="none" labelledBy="wa-chat-title">
  <PageHeader
    titleId="wa-chat-title"
    title={m.waChat_title()}
    subtitle={m.waChat_subtitle()}
    sticky={false}
  >
    {#snippet leading()}
      <ChannelBrandIcon channel="whatsapp" size={iconSizes.md} class="shrink-0" />
    {/snippet}
    {#snippet primaryActions()}
      {#if gateway && canSendRole && catalog === 'ok' && accounts.length > 0}
        <Button variant="primary" size="sm" onclick={openNewChat}>
          <MessageSquarePlus size={iconSizes.sm} aria-hidden="true" />
          {m.waChat_newChat()}
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  <PageBody padding="none" scroll="none">
    {#if !gateway}
      <div class="wa-empty" data-testid="wa-no-gateway">
        <EmptyState
          title={data.channel === 'dev' ? m.waChat_noGatewayDev() : m.waChat_noGatewayPrd()}
        >
          {#snippet action()}
            {#if canDiagnostics}
              <Button variant="outline" size="sm" href={DIAGNOSTICS}
                >{m.waChat_openDiagnostics()}</Button
              >
            {/if}
          {/snippet}
        </EmptyState>
      </div>
    {:else}
      <div class="wa-layout" data-has-selection={selected ? 'true' : 'false'}>
        <div class="wa-master" data-part="master">
          <div class="wa-master-head">
            <Select
              size="sm"
              label={m.waChat_accountFilter()}
              options={accountOptions}
              value={filter}
              onchange={(e: Event) => changeFilter((e.currentTarget as HTMLSelectElement).value)}
            />
            <p
              class="wa-status t-caption"
              data-tone={banner.tone}
              data-testid="wa-status"
              role="status"
            >
              {banner.text}
            </p>
            {#if catalog === 'unavailable'}
              <p class="wa-status t-caption" data-tone="warning">{m.waChat_catalogUnavailable()}</p>
            {/if}
          </div>
          <nav class="wa-list" aria-label={m.waChat_listLabel()}>
            {#if !accountsLoaded || !listLoaded}
              <div class="wa-loading"><Spinner /></div>
            {:else if accounts.length === 0}
              <EmptyState title={m.waChat_noAccounts()} compact />
            {:else if conversations.length === 0}
              <EmptyState title={m.waChat_noChats()} compact />
            {/if}
            {#each conversations as c (keyOf(c))}
              {@const current = selected !== null && keyOf(selected) === keyOf(c)}
              <a
                class="wa-row"
                class:current
                href={`?account=${encodeURIComponent(c.accountId)}&chat=${encodeURIComponent(c.chatId)}`}
                aria-current={current ? 'true' : undefined}
                onclick={(e) => {
                  e.preventDefault();
                  openChat(c);
                }}
              >
                <span class="wa-row-top">
                  <span class="wa-row-name t-label">{displayName(c)}</span>
                  <span class="wa-row-when t-caption"
                    >{c.occurredAt ? fmtTimeAgo(c.occurredAt) : ''}</span
                  >
                </span>
                <span class="wa-row-snippet t-caption">
                  {#if c.direction === 'outbound'}↩{/if}
                  {c.content ?? ''}
                </span>
                {#if !filter && accounts.length > 1}
                  <span class="wa-row-account t-caption">
                    {accounts.find((a) => a.accountId === c.accountId)?.masked ?? ''}
                  </span>
                {/if}
              </a>
            {/each}
            {#if hasMore && conversations.length > 0}
              <Button
                variant="ghost"
                size="sm"
                disabled={loadingMore}
                onclick={() => void loadMore()}
              >
                {#if loadingMore}<Spinner />{:else}{m.omni_loadMore()}{/if}
              </Button>
            {/if}
          </nav>
        </div>

        <div class="wa-detail" data-part="detail">
          {#if selected}
            <div class="wa-back">
              <Button
                variant="ghost"
                size="sm"
                onclick={() => {
                  selected = null;
                  draft = '';
                  syncUrl();
                }}
              >
                <ArrowLeft size={iconSizes.md} aria-hidden="true" />
                {m.common_back()}
              </Button>
            </div>
            <ConversationThread
              messages={threadMessages}
              account={selectedAccount
                ? {
                    label: selectedAccount.label,
                    masked: selectedAccount.masked,
                    receiveOnly: selectedAccount.receiveOnly,
                    linked: selectedAccount.linked,
                  }
                : null}
              {canSend}
              sending={sender.sending}
              emptyText={selected.to ? m.waChat_newChatWith({ number: selected.to }) : undefined}
              bind:draft
              {onsend}
              onretry={(id) => sender.retry(id)}
              onsendagain={(id) => sender.sendAgain(id)}
            />
          {:else}
            <div class="wa-empty"><EmptyState title={m.waChat_chooseChat()} compact /></div>
          {/if}
        </div>
      </div>
    {/if}
  </PageBody>
</PageShell>

<Modal bind:open={newOpen} title={m.waChat_newChat()} size="sm">
  <form id="wa-new-chat" class="wa-new-chat" onsubmit={submitNewChat} novalidate>
    <Input
      label={m.waChat_numberLabel()}
      type="tel"
      inputmode="tel"
      autocomplete="off"
      placeholder="+51 9…"
      helper={newError ? undefined : m.waChat_numberHelp()}
      error={newError}
      bind:value={newNumber}
      oninput={() => (newError = undefined)}
    />
    <Select
      label={m.waChat_fromLabel()}
      options={accounts.map((a) => ({ value: a.accountId, label: accountOption(a) }))}
      bind:value={newFrom}
    />
  </form>
  {#snippet footer()}
    <Button variant="ghost" size="sm" onclick={() => (newOpen = false)}>{m.waChat_cancel()}</Button>
    <Button variant="primary" size="sm" type="submit" form="wa-new-chat" disabled={!newFrom}>
      {m.waChat_openChat()}
    </Button>
  {/snippet}
</Modal>

<style>
  .wa-layout {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .wa-master {
    width: 320px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--color-border);
  }
  .wa-master-head {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    border-bottom: 1px solid var(--color-border);
  }
  .wa-status {
    margin: 0;
    color: var(--color-text-secondary);
  }
  .wa-status[data-tone='success'] {
    color: var(--color-success-fg);
  }
  .wa-status[data-tone='warning'] {
    color: var(--color-warning-fg);
  }
  .wa-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    padding: var(--space-1);
  }
  .wa-loading {
    display: flex;
    justify-content: center;
    padding: var(--space-6) 0;
  }
  .wa-row {
    display: flex;
    flex-direction: column;
    gap: var(--space-0-5);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-md);
    color: var(--color-text-primary);
    text-decoration: none;
  }
  .wa-row:hover {
    background: var(--color-surface-2);
  }
  .wa-row.current {
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }
  .wa-row.current .wa-row-name {
    color: var(--color-accent);
  }
  .wa-row-top {
    display: flex;
    justify-content: space-between;
    gap: var(--space-2);
    min-width: 0;
  }
  .wa-row-name,
  .wa-row-snippet {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wa-row-when,
  .wa-row-snippet,
  .wa-row-account {
    color: var(--color-text-secondary);
  }
  .wa-row-when {
    flex-shrink: 0;
  }
  .wa-detail {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .wa-back {
    display: none;
    padding: var(--space-2);
    border-bottom: 1px solid var(--color-border);
  }
  .wa-empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    padding: var(--space-6);
  }
  .wa-new-chat {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  @media (max-width: 767.98px) {
    .wa-master {
      width: 100%;
      border-right: 0;
    }
    .wa-detail {
      display: none;
    }
    [data-has-selection='true'] .wa-master {
      display: none;
    }
    [data-has-selection='true'] .wa-detail,
    [data-has-selection='true'] .wa-back {
      display: flex;
    }
  }
</style>
