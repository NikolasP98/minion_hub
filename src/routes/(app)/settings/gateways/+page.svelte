<script lang="ts">
  import { appLocale } from '$lib/utils/format';
  import { iconSizes, Button, Input, Card, PageHeader } from '$lib/components/ui';
  import { page } from '$app/state';
  import { invalidateAll, goto } from '$lib/navigation';
  import ScanLine from '$lib/components/decorations/ScanLine.svelte';
  import GatewayUpdateCard from '$lib/components/settings/GatewayUpdateCard.svelte';
  import { addHost, removeHost, updateHost, hostsState } from '$lib/state/features/hosts.svelte';
  import { wsConnect } from '$lib/services/gateway.svelte';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import * as m from '$lib/paraglide/messages';
  import { Plus, Plug, Trash2, Wrench, Pencil, X, Check, Wifi, WifiOff } from 'lucide-svelte';
  import { toastAsync, toastError, toastSuccess } from '$lib/state/ui/toast.svelte';
  import { tryUseActions } from '$lib/services/actions/context';
  import { checkedRefresh } from '$lib/services/actions/refresh';
  import {
    requireOk,
    runCompoundMutation,
    runTrackedCommand,
  } from '$lib/services/actions/mutations';

  const { data } = $props();

  // ── Add form ────────────────────────────────────────────────────────
  let name = $state('');
  let url = $state('');
  let token = $state('');
  let adding = $state(false);
  let addError = $state<string | null>(null);
  type GatewayDraft = { name: string; url: string; token: string };
  let repairDraft = $state<GatewayDraft | null>(null);
  let addUnknown = $state(false);
  const actions = tryUseActions();
  let repairScopeVersion = actions?.scopeVersion;

  $effect(() => {
    const scopeVersion = actions?.scopeVersion;
    if (scopeVersion === repairScopeVersion) return;
    repairScopeVersion = scopeVersion;
    repairDraft = null;
    addUnknown = false;
    addError = null;
    adding = false;
    name = '';
    url = '';
    token = '';
  });

  // ── Inline edit (Turso hosts) ────────────────────────────────────────
  let editingId = $state<string | null>(null);
  let editName = $state('');
  let editUrl = $state('');
  let editToken = $state('');

  async function addGateway() {
    if (adding || addUnknown) return;
    adding = true;
    addError = null;
    const repair = repairDraft;
    const draft = repair ?? { name: name.trim(), url: url.trim(), token: token.trim() };
    const scopeVersion = actions?.scopeVersion;
    try {
      const outcome = await runTrackedCommand(actions, 'settings.gateway.add', (context) =>
        runCompoundMutation({
          context,
          committed: repair ?? undefined,
          primaryAttemptId: 'settings.gateway.add.server',
          primary: async (signal) => {
            const response = await fetch('/api/servers', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(draft),
              signal,
            });
            await requireOk(response, 'Could not add gateway.');
            return draft;
          },
          followupAttemptId: 'settings.gateway.add.gateway',
          followup: async (committedDraft, signal) => {
            const response = await fetch('/api/gateways', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(committedDraft),
              signal,
            });
            await requireOk(response, 'Could not finish adding gateway.');
          },
          onPrimaryCommitted: (committedDraft) => {
            repairDraft = committedDraft;
          },
          onFollowupCommitted: () => {
            repairDraft = null;
            name = '';
            url = '';
            token = '';
          },
          refresh: () =>
            checkedRefresh(
              () => invalidateAll(),
              () => page,
            ),
          refreshAttemptId: 'settings.gateway.add.refresh',
        }),
      );
      if (actions && actions.scopeVersion !== scopeVersion) return;
      if (outcome.status === 'succeeded') {
        toastSuccess('Server added');
        return;
      }
      if (outcome.status === 'committed-refreshing') {
        addError = m.asyncAction_refreshing();
      } else if (outcome.status === 'partial') {
        addError = m.asyncAction_partial();
      } else if (outcome.status === 'unknown') {
        addUnknown = true;
        addError = m.asyncAction_unknown();
      } else {
        addError =
          outcome.error instanceof Error ? outcome.error.message : 'Could not add gateway.';
      }
      toastError('Failed to add gateway', addError);
    } finally {
      if (!actions || actions.scopeVersion === scopeVersion) adding = false;
    }
  }

  async function removePgGateway(id: string) {
    try {
      await toastAsync(
        fetch(`/api/gateways/${id}`, { method: 'DELETE' }).then(async (res) => {
          if (!res.ok) throw new Error('Delete failed');
        }),
        {
          loading: 'Removing gateway…',
          getOutcome: () => ({ type: 'success', title: 'Server removed' }),
          onError: (err: unknown) => ({
            title: 'Failed to remove gateway',
            description: err instanceof Error ? err.message : 'Delete failed',
          }),
        },
      );
      await invalidateAll();
    } catch {
      // Error shown via toast
    }
  }

  async function saveEdit() {
    if (!editingId || !editName.trim() || !editUrl.trim()) return;
    try {
      await updateHost(editingId, {
        name: editName.trim(),
        url: editUrl.trim(),
        token: editToken.trim(),
      });
      editingId = null;
      await invalidateAll();
    } catch {
      // Error shown via toast in updateHost
    }
  }
  function startEdit(host: { id: string; name: string; url: string }) {
    editingId = host.id;
    editName = host.name;
    editUrl = host.url;
    // Token field starts blank — submitting empty preserves the server-stored value.
    editToken = '';
  }

  function cancelEdit() {
    editingId = null;
  }

  async function removeTursoHost(id: string, name: string) {
    if (!confirm(`Delete gateway "${name}"?`)) return;
    try {
      await removeHost(id);
      await invalidateAll();
    } catch {
      // Error shown via toast in removeHost
    }
  }

  function connect(host: { id: string }) {
    hostsState.activeHostId = host.id;
    wsConnect();
  }

  function formatTime(ts: number | null | undefined): string {
    if (!ts) return m.hosts_never();
    return new Date(ts).toLocaleString(appLocale());
  }

  // Deduplicate: a host is in "both" if its URL appears in both lists
  const tursoUrlSet = $derived(new Set(data.tursoHosts.map((h: { url: string }) => h.url)));
  const pgOnly = $derived(data.pgGateways.filter((g: { url: string }) => !tursoUrlSet.has(g.url)));
</script>

<PageHeader title={m.hosts_title()} subtitle={m.settings_gateways_desc()} />

<div class="flex-1 overflow-y-auto p-6 space-y-8">
  <section>
    <GatewayUpdateCard gatewayCount={data.pgGateways.length} />

    <!-- Add form -->
    <div class="border border-border rounded-lg overflow-hidden mb-6">
      <div class="relative px-4 py-3 border-b border-border bg-bg/60 flex items-center gap-2">
        <ScanLine speed={10} opacity={0.02} />
        <Plug size={iconSizes.xs} class="text-muted-strong" />
        <span class="text-xs font-mono text-muted uppercase tracking-widest"
          >{m.hosts_newServer()}</span
        >
      </div>
      <div class="p-4 space-y-3">
        <Input
          ariaLabel={m.hosts_name()}
          bind:value={name}
          placeholder={m.hosts_namePlaceholder()}
          class="w-full font-mono"
          disabled={!!repairDraft || addUnknown}
        />
        <Input
          ariaLabel={m.hosts_url()}
          bind:value={url}
          type="url"
          placeholder={m.hosts_urlPlaceholder()}
          class="w-full font-mono"
          disabled={!!repairDraft || addUnknown}
        />
        <Input
          ariaLabel={m.hosts_token()}
          bind:value={token}
          type="password"
          placeholder={m.hosts_tokenPlaceholder()}
          class="w-full font-mono"
          disabled={!!repairDraft || addUnknown}
        />
        {#if addError}<p class="text-xs text-[var(--color-danger-fg)]" role="alert">
            {addError}
          </p>{/if}
        <Button
          variant="primary"
          onclick={addGateway}
          loading={adding}
          disabled={addUnknown || !name || !url || !token}
          class="font-mono"
        >
          {#if !adding}<Plus size={iconSizes.sm} />{/if}
          {repairDraft ? m.asyncAction_retry() : m.hosts_addServer()}
        </Button>
        {#if addUnknown}
          <Button variant="outline" onclick={() => window.location.reload()} class="font-mono">
            {m.asyncAction_reload()}
          </Button>
        {/if}
      </div>
    </div>

    <!-- Unified gateway list (Turso hosts = source of truth for WS connect) -->
    {#if data.tursoHosts.length === 0 && pgOnly.length === 0}
      <Card padding="md" class="text-center">
        <p class="text-sm text-muted-foreground">{m.hosts_noServers()}</p>
        <p class="text-xs text-muted-strong mt-1">{m.hosts_noServersHint()}</p>
      </Card>
    {:else}
      <ul class="space-y-2">
        {#each data.tursoHosts as host (host.id)}
          {@const isConnected = conn.connected && hostsState.activeHostId === host.id}
          <li
            class="border border-border rounded-lg overflow-hidden bg-card {isConnected
              ? 'border-accent/40'
              : ''}"
          >
            {#if editingId === host.id}
              <div class="p-3 space-y-2">
                <Input
                  ariaLabel={m.hosts_name()}
                  bind:value={editName}
                  size="sm"
                  placeholder={m.hosts_namePlaceholder()}
                  class="w-full font-mono"
                />
                <Input
                  ariaLabel={m.hosts_url()}
                  bind:value={editUrl}
                  type="url"
                  size="sm"
                  placeholder={m.hosts_urlPlaceholder()}
                  class="w-full font-mono"
                />
                <Input
                  ariaLabel={m.hosts_token()}
                  bind:value={editToken}
                  type="password"
                  size="sm"
                  placeholder={m.hosts_tokenPlaceholder()}
                  class="w-full font-mono"
                />
                <div class="flex gap-2 justify-end">
                  <Button variant="ghost" size="sm" onclick={cancelEdit} class="font-mono"
                    ><X size={iconSizes.xs} /> {m.hosts_cancel()}</Button
                  >
                  <Button variant="primary" size="sm" onclick={saveEdit} class="font-mono"
                    ><Check size={iconSizes.xs} /> {m.hosts_save()}</Button
                  >
                </div>
              </div>
            {:else}
              <div class="flex items-center gap-3 px-4 py-3">
                <div class="flex-1 min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="text-sm font-medium text-foreground truncate">{host.name}</span>
                    {#if isConnected}
                      <span
                        class="flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-success/10 text-success text-xs font-medium"
                      >
                        <Wifi size={iconSizes.xs} />
                        {m.hosts_connect()}
                      </span>
                    {:else}
                      <span
                        class="flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-surface-3 text-muted-foreground text-xs font-medium"
                      >
                        <WifiOff size={iconSizes.xs} />
                        {m.hosts_offline()}
                      </span>
                    {/if}
                  </div>
                  <div class="flex items-center gap-2 mt-0.5">
                    <span class="text-xs text-muted-foreground font-mono truncate">{host.url}</span>
                    <span class="text-xs text-muted-strong">&middot;</span>
                    <span class="text-xs text-muted-strong"
                      >{m.hosts_lastConnected({ time: formatTime(host.lastConnectedAt) })}</span
                    >
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  {#if !isConnected}
                    <Button
                      variant="outline"
                      size="sm"
                      onclick={() => connect(host)}
                      class="font-mono"
                    >
                      {m.hosts_connect()}
                    </Button>
                  {/if}
                  <Button
                    variant="ghost"
                    size="icon"
                    onclick={() => goto(`/settings/provision?server=${host.id}`)}
                    title={m.hosts_provision()}
                    aria-label={m.hosts_provision()}
                  >
                    <Wrench size={iconSizes.sm} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onclick={() => startEdit(host)}
                    title={m.common_edit()}
                    aria-label={m.common_edit()}
                  >
                    <Pencil size={iconSizes.sm} />
                  </Button>
                  <Button
                    variant="danger"
                    size="icon"
                    onclick={() => removeTursoHost(host.id, host.name)}
                    title={m.hosts_delete()}
                    aria-label={m.hosts_delete()}
                  >
                    <Trash2 size={iconSizes.sm} />
                  </Button>
                </div>
              </div>
            {/if}
          </li>
        {/each}

        <!-- PG-only gateways (not yet in Turso — no WS connect button) -->
        {#each pgOnly as g (g.id)}
          <li
            class="border border-border/50 border-dashed rounded-lg px-4 py-3 flex items-center justify-between opacity-70"
          >
            <div class="min-w-0">
              <div class="text-sm text-foreground truncate">
                {g.name} <span class="text-xs text-muted font-mono ml-1">{m.hosts_pgOnly()}</span>
              </div>
              <div class="text-xs text-muted font-mono truncate">{g.url}</div>
            </div>
            <Button
              variant="danger"
              size="icon"
              onclick={() => removePgGateway(g.id)}
              title={m.hosts_delete()}
              aria-label={m.hosts_delete()}
              class="shrink-0"
            >
              <Trash2 size={iconSizes.sm} />
            </Button>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</div>
