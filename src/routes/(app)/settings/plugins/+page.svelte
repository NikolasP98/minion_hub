<script lang="ts">
  import { Button, Toggle, PageHeader, iconSizes } from '$lib/components/ui';
  import * as m from '$lib/paraglide/messages';
  import { invalidate } from '$app/navigation';
  import { untrack } from 'svelte';
  import { createOptimistic } from '$lib/utils/optimistic';
  import { page } from '$app/state';
  import {
    Puzzle,
    AlertTriangle,
    Copy,
    Check,
    PlugZap,
    ArrowUpRight,
    ServerCrash,
    Loader2,
  } from 'lucide-svelte';
  import { BRAND_ICON_SET, PLUGIN_ICON_MAP } from '$lib/plugins/icon-map';
  import ChannelBrandIcon from '$lib/components/channels/ChannelBrandIcon.svelte';
  import PluginIframe from '$lib/plugins/PluginIframe.svelte';
  import type { Theme } from '$lib/plugins/bridge-protocol';
  import { pluginNavState, refreshPluginNav, samePluginScope } from '$lib/state/plugin-nav.svelte';
  import type { PluginUiManifestOccupant } from '$lib/plugins/plugin-types';
  import { PLUGIN_RPC, gatewayMethodAllowed } from '$lib/services/gateway/platform-admin-methods';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  // Snapshot the hub theme + every CSS custom property declared on :root so
  // plugin iframes can inherit the live design tokens. Plain `let` (not
  // $derived/$state) — the values are read once when PluginIframe mounts and
  // making them reactive would tear down the bridge on every read.
  // svelte-ignore non_reactive_update
  let theme: Theme = 'light';
  let tokens: Record<string, string> = {};
  if (typeof document !== 'undefined') {
    theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    const root = document.documentElement;
    const computed = getComputedStyle(root);
    // Hub theme runtime sets `--color-*` / `--theme-*` etc as INLINE styles on
    // <html>, not in stylesheets. Walk inline first.
    for (const name of Array.from(root.style)) {
      if (name.startsWith('--')) tokens[name] = root.style.getPropertyValue(name).trim();
    }
    // Then sweep any same-origin stylesheet `:root` blocks (CSS-defined tokens
    // like Tailwind's --radius). Inline values override since they're set last.
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of Array.from(rules)) {
        if (!(rule instanceof CSSStyleRule)) continue;
        if (!/^:root\b/.test(rule.selectorText)) continue;
        for (const name of Array.from(rule.style)) {
          if (name.startsWith('--') && !(name in tokens))
            tokens[name] = computed.getPropertyValue(name).trim();
        }
      }
    }
  }

  type PanelRow = Pick<PluginUiManifestOccupant, 'pluginId' | 'title' | 'description' | 'icon'> &
    Partial<PluginUiManifestOccupant>;
  let selected = $state<string | null>(null);
  let inventory = $state.raw<PageData | null>(null);
  const scopeFor = (value: PageData) =>
    value.orgId
      ? { orgId: value.orgId, buildChannel: value.buildChannel, gatewayId: value.gatewayId }
      : null;
  const currentInventory = $derived(inventory ?? data);
  const scope = $derived(scopeFor(currentInventory));
  const matchesStore = $derived(samePluginScope(scope, pluginNavState.scope));
  const switchUnknown = $derived(
    pluginNavState.scope ? pluginNavState.off === null : Boolean(currentInventory.error),
  );
  const rows = $derived.by(() => {
    const result = new Map<string, PanelRow>();
    if (matchesStore) {
      for (const entry of [...currentInventory.entries, ...currentInventory.offEntries])
        result.set(entry.pluginId, entry);
      for (const entry of Object.values(pluginNavState.settingsByPluginId))
        result.set(entry.pluginId, entry);
    }
    return [...result.values()];
  });
  const current = $derived(rows.find((entry) => entry.pluginId === selected) ?? rows[0]);
  const sendersByPlugin = $derived(
    new Map(
      currentInventory.offEntries.map((entry, index) => [
        entry.pluginId,
        currentInventory.offSenderSummary?.[index],
      ]),
    ),
  );
  const gatewayLabel = $derived(
    currentInventory.buildChannel === 'dev' ? m.plugin_gateway_dev() : m.plugin_gateway_prd(),
  );
  const scopeKey = $derived(JSON.stringify(scope));

  $effect.pre(() => {
    const next = data;
    const previous = untrack(() => inventory);
    if (!next.error || !previous || !samePluginScope(scopeFor(previous), scopeFor(next)))
      inventory = next;
  });

  $effect(() => {
    const target = page.url.searchParams.get('plugin');
    if (target) selected = target;
  });

  let refreshing = $state(false);
  async function refresh() {
    refreshing = true;
    try {
      await Promise.all([refreshPluginNav(), invalidate('settings:plugins')]);
    } finally {
      refreshing = false;
    }
  }

  // Build a copy-paste-friendly snippet that the user can drop into
  // ~/.minion/gateway.json under the dotted path
  // gateway.controlUi.allowedOrigins (relative to JSON root). The hint
  // is purely cosmetic — the actual edit happens on the gateway host.
  // Path is `gateway.controlUi.allowedOrigins` and the dotted notation is
  // RELATIVE to JSON root — i.e. `controlUi` lives under a `gateway` key
  // in the file. Patching `controlUi` at root crashes the gateway with
  // "Unrecognized key: controlUi".
  const allowedOriginsSnippet = $derived(
    JSON.stringify({ gateway: { controlUi: { allowedOrigins: [data.hubOrigin] } } }, null, 2),
  );

  const enabledOpt = createOptimistic<boolean>();
  let toggleError = $state<string | null>(null);
  let restartRequired = $state(false);

  function isOff(entry: { pluginId: string; orgEnabled?: boolean }): boolean {
    if (switchUnknown) return false;
    return pluginNavState.off?.includes(entry.pluginId) ?? entry.orgEnabled === false;
  }

  async function toggleEnabled(entry: PanelRow, next: boolean) {
    const { gatewayId, buildChannel } = currentInventory;
    if (!matchesStore || switchUnknown || !gatewayId) return;
    toggleError = null;
    const key = scopeKey + entry.pluginId;
    const ok = await enabledOpt.run(key, next, async () => {
      const res = await fetch(`/api/plugins/${encodeURIComponent(entry.pluginId)}/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: next, buildChannel, gatewayId }),
      });
      try {
        if (res.status === 403) {
          toggleError = m.pluginsPage_toggleForbidden();
          return false;
        }
        const body = (await res.json()) as { ok?: boolean; restartRequired?: boolean };
        if (!res.ok || body.ok === false) return false;
        if (body.restartRequired) restartRequired = true;
        return true;
      } finally {
        await refresh();
      }
    });
    if (!ok && !toggleError) toggleError = m.pluginsPage_toggleFailed();
  }

  function statusDotClass(entry: {
    pluginId: string;
    enabled?: boolean;
    status?: string;
    pluginError?: string;
  }): string {
    if (entry.status === 'error' || entry.pluginError) return 'bg-destructive';
    if (isOff(entry)) return 'bg-muted-foreground/40';
    return 'bg-success';
  }

  function statusLabel(entry: {
    pluginId: string;
    enabled?: boolean;
    status?: string;
    pluginError?: string;
  }): string {
    if (switchUnknown) return m.plugin_state_unknown();
    if (entry.status === 'error' || entry.pluginError) return 'Error';
    if (isOff(entry)) return 'Disabled';
    if (entry.status === 'loaded') return 'Loaded';
    return entry.status ?? 'Unknown';
  }

  // Save bar state hoisted out of PluginIframe via bindable props so the new
  // header can host the Save button alongside the on/off toggle (avoids the
  // duplicate-header that PluginIframe's internal sticky bar produced).
  let saveDirty = $state(false);
  let saveSaving = $state(false);
  let saveError = $state<string | null>(null);
  let saveOk = $state(false);
  let saveRestart = $state(false);
  let triggerSaveFn: (() => void) | null = $state(null);

  let copied = $state(false);
  async function copySnippet() {
    try {
      await navigator.clipboard.writeText(allowedOriginsSnippet);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      copied = false;
    }
  }
</script>

<div class="flex min-h-0 flex-1 flex-col p-6 md:p-10">
  <div class="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-4">
    <PageHeader title={m.pluginsPage_title()} subtitle={m.pluginsPage_subtitle()} sticky={false}>
      {#snippet leading()}<PlugZap size={iconSizes.md} class="text-muted-foreground" />{/snippet}
    </PageHeader>

    {#if data.error}
      <div
        class="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm"
        role="status"
      >
        <div class="flex items-start gap-3">
          {#if data.errorKind === 'unreachable'}
            <ServerCrash size={iconSizes.md} class="mt-0.5 shrink-0 text-destructive" />
          {:else}
            <AlertTriangle size={iconSizes.md} class="mt-0.5 shrink-0 text-destructive" />
          {/if}
          <div class="flex-1 space-y-3">
            <div>
              <p class="font-medium text-destructive">
                {#if data.errorKind === 'originNotAllowed'}
                  {m.pluginsPage_originNotAllowed()}
                {:else if data.errorKind === 'unreachable'}
                  {m.pluginsPage_unreachable()}
                {:else}
                  {m.pluginsPage_loadFailed()}
                {/if}
              </p>
              <p class="mt-1 break-all text-muted-foreground">{data.error}</p>
            </div>

            {#if data.errorKind === 'originNotAllowed'}
              <div class="space-y-2">
                <p class="text-foreground">
                  The hub is loading from
                  <code class="rounded bg-muted px-1.5 py-0.5 text-xs">{data.hubOrigin}</code>. Add
                  it to
                  <code class="rounded bg-muted px-1.5 py-0.5 text-xs"
                    >gateway.controlUi.allowedOrigins</code
                  >
                  on the gateway host (e.g.
                  <code class="rounded bg-muted px-1.5 py-0.5 text-xs">~/.minion/gateway.json</code
                  >):
                </p>
                <div class="relative">
                  <pre
                    class="overflow-x-auto rounded-md border border-border bg-bg p-3 text-xs"><code
                      >{allowedOriginsSnippet}</code
                    ></pre>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onclick={copySnippet}
                    class="absolute right-2 top-2"
                    aria-label={m.a11y0_copySnippet()}
                  >
                    {#if copied}
                      <Check size={iconSizes.xs} /> {m.pluginsPage_copied()}
                    {:else}
                      <Copy size={iconSizes.xs} /> {m.pluginsPage_copy()}
                    {/if}
                  </Button>
                </div>
                <p class="text-xs text-muted-foreground">
                  {m.pluginsPage_restartMessage()}
                </p>
              </div>
            {/if}

            <div class="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                type="button"
                onclick={refresh}
                loading={refreshing}
              >
                {refreshing ? m.pluginsPage_retrying() : m.common_retry()}
              </Button>
            </div>
          </div>
        </div>
      </div>
    {/if}

    {#if !data.error && rows.length === 0 && matchesStore}
      <div
        class="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border bg-card px-6 py-10 text-center"
      >
        <div class="rounded-full bg-muted p-3">
          <Puzzle size={iconSizes.lg} class="text-muted-foreground" />
        </div>
        <div class="space-y-1">
          <p class="text-sm font-medium">{m.pluginsPage_empty()}</p>
          <p class="max-w-sm text-xs text-muted-foreground">
            {m.pluginsPage_emptyDescription()}
          </p>
        </div>
        <Button variant="outline" size="sm" href="/marketplace/plugins" class="mt-1">
          {m.pluginsPage_browseMarketplace()}
          <ArrowUpRight size={iconSizes.xs} />
        </Button>
      </div>
    {/if}

    {#if rows.length > 0}
      <div class="flex min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-card">
        <div class="grid min-h-0 w-full grid-cols-1 md:grid-cols-[16rem_1fr]">
          <nav
            class="min-h-0 overflow-y-auto border-b border-border md:border-b-0 md:border-r"
            aria-label={m.pluginsPage_navLabel()}
          >
            <ul class="flex flex-row overflow-x-auto md:flex-col md:overflow-x-visible">
              {#each rows as entry (entry.pluginId)}
                {@const active = current?.pluginId === entry.pluginId}
                {@const entryOff = isOff(entry)}
                {@const icon = entry.icon ?? (entryOff ? entry.pluginId : undefined)}
                {@const senderSummary = sendersByPlugin.get(entry.pluginId)}
                <li data-plugin-off-row={entryOff ? entry.pluginId : undefined}>
                  <!-- Selection = accent-TINTED surface + accent text (house pattern,
                       same as the sidebar nav) — never a full accent fill: on-accent
                       is near-black on most themes and drowns icons/status dots. -->
                  <Button
                    variant="ghost"
                    type="button"
                    onclick={() => (selected = entry.pluginId)}
                    aria-current={active ? 'page' : undefined}
                    class="group relative !h-auto !w-full !justify-start !rounded-none !px-4 !py-3 text-left {active
                      ? '!bg-accent/10'
                      : ''}"
                  >
                    <span
                      class="mt-0.5 inline-flex items-center justify-center text-base leading-none"
                      class:text-muted-foreground={!active}
                      class:text-link={active}
                    >
                      {#if icon && /\p{Extended_Pictographic}/u.test(icon)}
                        {icon}
                      {:else if icon && BRAND_ICON_SET.has(icon)}
                        <ChannelBrandIcon channel={icon} size={iconSizes.sm} />
                      {:else if icon && PLUGIN_ICON_MAP[icon]}
                        {@const IconComp = PLUGIN_ICON_MAP[icon]}
                        <IconComp size={iconSizes.sm} />
                      {:else}
                        <Puzzle size={iconSizes.sm} />
                      {/if}
                    </span>
                    <span class="group/dot relative mt-1.5 shrink-0">
                      <span
                        class="block size-2 rounded-full ring-2 ring-card transition-colors {statusDotClass(
                          entry,
                        )}"
                        aria-label={statusLabel(entry)}
                      ></span>
                      <span
                        role="tooltip"
                        class="pointer-events-none absolute left-1/2 top-full z-[var(--layer-popover)] mt-2 hidden -translate-x-1/2 whitespace-nowrap rounded-md border border-border bg-popover px-2.5 py-1.5 text-left text-xs leading-tight text-popover-foreground shadow-lg group-hover/dot:block"
                      >
                        <span class="flex items-center gap-1.5 font-medium">
                          <span class="size-1.5 rounded-full {statusDotClass(entry)}"></span>
                          {statusLabel(entry)}
                        </span>
                        <span class="mt-1 block font-mono text-xs text-muted-foreground"
                          >{entry.pluginId}{entry.pluginVersion
                            ? ` · v${entry.pluginVersion}`
                            : ''}</span
                        >
                        {#if entry.pluginError}
                          <span class="mt-1 block max-w-[18rem] whitespace-normal text-destructive"
                            >{entry.pluginError}</span
                          >
                        {/if}
                      </span>
                    </span>
                    <span class="min-w-0 flex-1">
                      <span
                        class="block truncate font-medium"
                        class:text-foreground={!active}
                        class:text-link={active}>{entry.title}</span
                      >
                      {#if entry.description}
                        <span class="mt-0.5 block truncate text-xs text-muted-foreground">
                          {entry.description}
                        </span>
                      {/if}
                      <span class="mt-1 block truncate font-mono text-xs text-muted-foreground">
                        {entry.pluginId}
                      </span>
                    </span>
                  </Button>
                  {#if entryOff}
                    <div class="flex items-center justify-between gap-2 px-4 pb-3">
                      <span class="t-caption text-muted-foreground">{gatewayLabel}</span>
                      <Toggle
                        checked={enabledOpt.get(scopeKey + entry.pluginId, false)}
                        ariaLabel={`${m.pluginsPage_enable()} ${entry.title}`}
                        aria-description={gatewayLabel}
                        pending={enabledOpt.isPending(scopeKey + entry.pluginId)}
                        disabled={!currentInventory.gatewayId || switchUnknown}
                        onchange={(next) => toggleEnabled(entry, next)}
                        size="sm"
                      />
                    </div>
                    {#if senderSummary?.confirmed}
                      <p class="t-caption px-4 pb-2" data-plugin-still-sends>
                        {m.plugin_sender_count({ count: senderSummary.confirmed })}
                      </p>
                    {/if}
                    {#if senderSummary?.flowsMaySend}
                      <p class="t-caption px-4 pb-2" data-plugin-still-sends>
                        {m.plugin_flow_may_send()}
                      </p>
                    {/if}
                  {/if}
                </li>
              {/each}
            </ul>
          </nav>

          <div class="flex min-h-0 min-w-0 flex-col">
            {#if current}
              {@const off = isOff(current)}
              {@const on = enabledOpt.get(scopeKey + current.pluginId, !off)}
              {@const busy = enabledOpt.isPending(scopeKey + current.pluginId)}
              <div class="flex items-center justify-end gap-3 border-b border-border px-4 py-2">
                {#if !off && saveSaving}
                  <span class="flex items-center gap-1.5 text-xs">
                    <Loader2 size={iconSizes.xs} class="animate-spin text-muted-foreground" />
                    <span class="text-muted-foreground">{m.pluginsPage_saving()}</span>
                  </span>
                {:else if !off && saveError}
                  <span class="flex items-center gap-1.5 text-xs">
                    <AlertTriangle size={iconSizes.xs} class="text-destructive" />
                    <span class="text-destructive">{saveError}</span>
                  </span>
                {:else if !off && saveOk}
                  <span class="flex items-center gap-1.5 text-xs">
                    <Check size={iconSizes.xs} class="text-success" />
                    <span class="text-foreground"
                      >{saveRestart ? m.pluginsPage_savedRestart() : m.pluginsPage_saved()}</span
                    >
                  </span>
                {:else if !off && saveDirty}
                  <span class="flex items-center gap-1.5 text-xs">
                    <span class="inline-block h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true"
                    ></span>
                    <span class="text-muted-foreground">{m.pluginsPage_unsavedChanges()}</span>
                  </span>
                {/if}
                {#if !off && (saveDirty || saveSaving)}
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onclick={() => triggerSaveFn?.()}
                    loading={saveSaving}
                    disabled={!saveDirty}
                  >
                    {saveSaving ? m.pluginsPage_saving() : m.pluginsPage_saveButton()}
                  </Button>
                {/if}
                {#if !off}
                  <span class="t-caption text-muted-foreground">{gatewayLabel}</span>
                {/if}
                {#if !off && switchUnknown}
                  <span class="t-caption text-muted-foreground">{m.plugin_state_unknown()}</span>
                {:else if !off}
                  <Toggle
                    checked={on}
                    ariaLabel={`${on ? m.pluginsPage_disable() : m.pluginsPage_enable()} ${current.title}`}
                    aria-description={gatewayLabel}
                    pending={busy}
                    disabled={!currentInventory.gatewayId}
                    onchange={(next) => toggleEnabled(current, next)}
                    size="sm"
                  />
                {/if}
              </div>
              {#if toggleError}
                <div
                  class="border-b border-destructive/40 bg-destructive/5 px-4 py-2 text-xs text-destructive"
                  role="alert"
                >
                  {m.pluginsPage_toggleFailed()}: {toggleError}
                </div>
              {/if}
              {#if restartRequired}
                <div
                  class="flex items-center gap-2 border-b border-warning/40 bg-warning/5 px-4 py-2 text-xs text-warning"
                >
                  <AlertTriangle size={iconSizes.xs} />
                  {m.pluginsPage_restartRequired()}
                </div>
              {/if}
              <div class="flex min-h-0 flex-1 flex-col">
                <!-- Spec 045: a plugin's settings frame saves over plugin RPCs (gateway admin). -->
                {#if off}
                  <p class="t-caption px-4 py-3 text-muted-foreground">{m.plugin_turned_off()}</p>
                {:else if current.entrypoint && gatewayMethodAllowed(PLUGIN_RPC)}
                  {#key scopeKey + current.pluginId}
                    <PluginIframe
                      pluginId={current.pluginId}
                      entrypoint={current.entrypoint}
                      gatewayUrl={currentInventory.gatewayBaseUrl}
                      {theme}
                      {tokens}
                      compat={current.compat}
                      pluginStatus={current.status}
                      externalSaveBar
                      fillContainer
                      bind:dirty={saveDirty}
                      bind:saving={saveSaving}
                      bind:saveError
                      bind:saveOk
                      bind:restartRequired={saveRestart}
                      bindTriggerSave={(fn) => (triggerSaveFn = fn)}
                    />
                  {/key}
                {:else if !current.entrypoint && !switchUnknown}
                  <p class="t-caption px-4 py-3 text-muted-foreground">
                    {m.plugin_panel_loading()}
                  </p>
                {/if}
              </div>
            {/if}
          </div>
        </div>
      </div>
    {/if}
  </div>
</div>
