<script lang="ts">
  import { canonicalPath } from '$lib/canonical-path';
  import { settingsLayer } from '$lib/nav/settings-layer.svelte';
  import GlobalDropTarget from '$lib/components/layout/GlobalDropTarget.svelte';
  import { provideDropRegistry } from '$lib/shell/drop-context.svelte';
  import Topbar from '$lib/components/layout/Topbar.svelte';
  import Sidebar from '$lib/components/layout/Sidebar.svelte';
  // Eager (not idle-gated like the palette/shortcuts/g-nav/live-run group
  // below): the launcher pill is persistent, always-visible chrome — not an
  // invoked-on-demand overlay — so it must render on first paint, not appear
  // ~0.3-1.5s later once requestIdleCallback fires (that gap read as "the
  // hover pill isn't there" — regression from the P2 boot-diet commit,
  // which mis-grouped it with the genuinely invoke-only overlays).
  import { setContext, type Snippet } from 'svelte';
  import { MAIN_LANDMARK } from '$lib/components/ui/foundations/PageShell.svelte';
  import * as a11yMessages from '$lib/paraglide/messages';
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import { beforeNavigate, afterNavigate, goto, preloadData, replaceState } from '$lib/navigation';
  import { provideViewMemory } from '$lib/shell/view-context';
  import { viewKey } from '$lib/shell/view-memory';
  import { preferenceOwner } from '$lib/state/ui/scoped-preference.svelte';
  import { captureScroll, restoreScroll, type ScrollPosition } from '$lib/shell/scroll-memory';
  import { openRecord, isCurrentPeek } from '$lib/records/peek.svelte';
  import { displayedGatewayTarget } from '$lib/dev-gateway-selection';
  import { page } from '$app/state';
  import { setInstanceMap } from '$lib/nav/alias-reroute';
  import { canonicalInstancePath, mainPathFor, type NavConfig } from '$lib/nav/custom-sections';
  import { navConfig } from '$lib/nav/nav-config.svelte';
  import { localizePath } from '$lib/canonical-path';
  import { DENIED_PAGE_PARAM, DENIED_PAGE_VALUE } from '$lib/access/denied-page';
  import { toastError } from '$lib/state/ui/toast.svelte';
  import { adminOnlyUrlHidden, canViewPath } from '$lib/access/can.svelte';
  import { hostsState, loadHosts } from '$lib/state/features/hosts.svelte';
  import { ensurePermissions } from '$lib/state/features/permissions.svelte';
  import { maybeRequestDailyKnock } from '$lib/state/features/notifications.svelte';
  import { hydratePluginNav } from '$lib/state/plugin-nav.svelte';
  import { QueryClient, QueryClientProvider } from '@tanstack/svelte-query';
  import { browser } from '$app/environment';
  import { queryClient } from '$lib/query/client';
  import { AppViewport } from '$lib/components/ui/foundations';
  import { density } from '$lib/state/ui/density.svelte';
  import AssistGuide from '$lib/components/assistant/AssistGuide.svelte';
  import RecordPeek from '$lib/records/RecordPeek.svelte';
  import { registerGlobalTools } from '$lib/assistant/global-tools';
  import { hasFeature } from '$lib/access/premium';
  import { inactiveSimulation, type RoleSimulationState } from '$lib/role-simulation';
  import {
    installRoleSimulationClient,
    retireAuthorityDocument,
  } from '$lib/services/role-simulation-client';
  import AuthorityRetirement from '$lib/components/layout/AuthorityRetirement.svelte';
  import { wsConnect, wsDisconnect } from '$lib/services/gateway.svelte';
  import SimulationFrame from '$lib/components/layout/SimulationFrame.svelte';
  import { clearScreenCache, screenCacheState } from '$lib/shell/screen-cache.svelte';

  // Capture before the first in-place refresh, even if no composer is mounted.
  displayedGatewayTarget(page.data);
  $effect.pre(() => {
    displayedGatewayTarget(page.data);
  });

  const simulation = $derived(
    (page.data as { roleSimulation?: RoleSimulationState }).roleSimulation ?? inactiveSimulation(),
  );
  let authorityRetiring = $state(false);
  const disposeSimulationClient =
    typeof window !== 'undefined'
      ? installRoleSimulationClient({
          readState: () => simulation,
          readOwner: () => `${page.data.user?.id ?? ''}:${page.data.activeOrgId ?? ''}`,
          onBeforeTransition: () => {
            wsDisconnect({ persistWorkshop: false });
            queryClient.clear();
            clearScreenCache();
          },
          onRejected: () => {
            if (!simulation.active) void wsConnect();
          },
          onRetire: () => {
            authorityRetiring = true;
            try {
              const { peek, ...cleanState } = page.state;
              if (peek) replaceState('', cleanState);
            } catch {
              /* The document nonce/fence still rejects historical raw payloads. */
            }
            try {
              wsDisconnect({ persistWorkshop: false });
            } finally {
              queryClient.clear();
              clearScreenCache();
            }
          },
        })
      : undefined;
  onDestroy(() => disposeSimulationClient?.());
  let displayedGeneration: string | undefined;
  $effect(() => {
    const generation = simulation.generation;
    if (displayedGeneration !== undefined && displayedGeneration !== generation) {
      authorityRetiring = true;
      untrack(() => {
        if (!retireAuthorityDocument()) window.location.reload();
      });
    }
    displayedGeneration = generation;
    if (simulation.active) untrack(() => wsDisconnect({ persistWorkshop: false }));
  });

  let { children }: { children: Snippet } = $props();

  provideDropRegistry();
  const viewMemory = provideViewMemory();
  let viewport: HTMLDivElement;
  let cancelRestore = () => {};
  let navigationEpoch = 0;
  viewMemory.reconcile(preferenceOwner());
  $effect.pre(() => {
    viewMemory.reconcile(preferenceOwner());
    settingsLayer.reconcile();
  });
  $effect.pre(() => setInstanceMap((page.data as { navConfig?: NavConfig }).navConfig));
  /**
   * A link the role may not open: stay on this page and say so. The client rule only decides whether
   * to ask first; the server's answer decides, so a stale rule or a 404 still navigates as usual.
   */
  let answered = '';
  async function askBeforeLeaving(url: URL) {
    const epoch = navigationEpoch;
    const result = await preloadData(url.href).catch(() => null);
    if (epoch !== navigationEpoch) return;
    if (
      result?.type === 'redirect' &&
      new URL(result.location, url).searchParams.get(DENIED_PAGE_PARAM) === DENIED_PAGE_VALUE
    )
      return toastError(a11yMessages.access_page_denied());
    answered = url.href;
    await goto(url);
  }
  beforeNavigate((navigation) => {
    const to = navigation.to;
    if (
      to?.route.id?.startsWith('/(app)') &&
      (navigation.type === 'link' || navigation.type === 'goto') &&
      to.url.href !== answered &&
      !page.error &&
      !simulation.active &&
      !canViewPath(to.url.pathname)
    ) {
      navigation.cancel();
      void askBeforeLeaving(to.url);
      return;
    }
    answered = '';
    // Capture the current successful URL even on the first leave after a hard
    // load, and after shallow query/hash updates that do not fire afterNavigate.
    settingsLayer.observe();
    navigationEpoch += 1;
    cancelRestore();
    viewMemory.capture();
    const owner = preferenceOwner();
    const fromModule = canonicalPath(page.url.pathname).split('/')[1];
    if (fromModule)
      viewMemory.write(
        owner,
        `module:${fromModule}`,
        page.url.pathname + page.url.search + page.url.hash,
      );

    if (!viewport) return;
    const peek = page.state.peek;
    viewMemory.write(preferenceOwner(), `shell:${viewKey(page.url)}`, {
      scroll: captureScroll(viewport),
      peek: peek ? { href: peek.href, mode: peek.mode } : null,
    });
  });
  // spec 037 I9/D8 — a moved page keeps rendering at its old URL and a stale slug still
  // resolves; the address becomes the canonical instance path so nav highlights it.
  // No remount, no goto. Returns true when the address was replaced.
  function replaceWithCanonicalAddress(): boolean {
    const canonical = canonicalPath(page.url.pathname);
    const fixed =
      mainPathFor(navConfig(), canonical) ?? canonicalInstancePath(navConfig(), canonical);
    if (!fixed) return false;
    replaceState(localizePath(fixed) + page.url.search + page.url.hash, page.state);
    return true;
  }
  /** Say once why the server sent the member Home, and drop the marker so a reload stays quiet. */
  function takeDeniedPageNotice(): boolean {
    if (page.url.searchParams.get(DENIED_PAGE_PARAM) !== DENIED_PAGE_VALUE) return false;
    toastError(a11yMessages.access_page_denied());
    const url = new URL(page.url);
    url.searchParams.delete(DENIED_PAGE_PARAM);
    void goto(url, { replaceState: true, noScroll: true, keepFocus: true });
    return true;
  }
  // TODO(handoff): Qualify CRM/POS leave-return with an authenticated session
  // before release; the headless fixture proves shared primitives, not live
  // route loads. See meta proposal 2026-10-19-hub-module-state-keep-alive and
  // docs/verification/2026-10-20-app-backlog/README.md.
  afterNavigate(async (navigation) => {
    // Hydrating a server-rendered page fires 'enter' before the router starts, when
    // replaceState throws; onMount's timeout canonicalizes the first address instead.
    if (navigation.type !== 'enter' && takeDeniedPageNotice()) return;
    const replaced = navigation.type !== 'enter' && replaceWithCanonicalAddress();
    settingsLayer.observe();
    if (replaced) return;
    const epoch = ++navigationEpoch;
    const owner = preferenceOwner();
    const saved = viewMemory.read<{
      scroll: ScrollPosition[];
      peek: { href: string; mode: 'modal' | 'tray' } | null;
    }>(owner, `shell:${viewKey(page.url)}`);
    // Historical payloads supply only a route/mode hint; their record data
    // must be fetched again under this document's current authority.
    const historical = page.state.peek;
    const rememberedPeek =
      saved?.peek ??
      (historical && !isCurrentPeek(historical)
        ? { href: historical.href, mode: historical.mode }
        : null);
    // An explicit fragment always wins over remembered scroll/panels.
    if (
      page.url.hash ||
      (!saved && !rememberedPeek) ||
      (navigation.type === 'enter' && !historical)
    )
      return;
    await tick();
    if (epoch !== navigationEpoch || preferenceOwner() !== owner || !viewport) return;
    if (saved) cancelRestore = restoreScroll(viewport, saved.scroll);
    if (rememberedPeek && !isCurrentPeek(page.state.peek))
      void openRecord(rememberedPeek.href, rememberedPeek.mode, { fallbackToPage: false });
  });
  onDestroy(() => {
    navigationEpoch += 1;
    cancelRestore();
  });

  // Workshop editor (a specific save, /agents/workshop/<id>) runs in an immersive
  // focus mode: the global left rail collapses so the spatial canvas is the hero.
  // The gallery (/agents/workshop) and the experiment subtabs (compare/groupchat/
  // leaderboard) keep the rail — only a save-id path is immersive.
  const WORKSHOP_NON_IMMERSIVE = /^\/agents\/workshop\/(compare|groupchat|leaderboard)(\/|$)/;
  const immersive = $derived(
    /^\/agents\/workshop\/[^/]+/.test(canonicalPath(page.url.pathname)) &&
      !WORKSHOP_NON_IMMERSIVE.test(canonicalPath(page.url.pathname)),
  );

  // Overlay chrome (palette, shortcuts, g-nav, live-run) is invisible until
  // invoked — mount after first idle so their chunks stay off the shell's
  // hydration path. Hotkeys go live once mounted (≤1.5s). FloatingAssistant
  // joins the idle group too: its launcher pill is always-visible chrome, but a
  // ≤1.5s late pill is a fair trade for keeping its import graph (carta-md +
  // KaTeX + the whole chat state, ~340KB) out of the shell chunk.
  let idleReady = $state(false);

  onMount(() => {
    // The first navigation event can precede this layout's mount. Capture the
    // successful initial workspace once the router is ready, after canonicalization.
    setTimeout(() => {
      if (takeDeniedPageNotice()) return;
      replaceWithCanonicalAddress();
      settingsLayer.observe();
    });
    void ensurePermissions();
    if (!simulation.active) void hydratePluginNav();
    // Assistant UI tools (navigate / pages / guide / choice) live for the app shell's lifetime.
    const disposeTools = simulation.active ? () => {} : registerGlobalTools();
    const markIdle = () => (idleReady = true);
    if ('requestIdleCallback' in window) requestIdleCallback(markIdle, { timeout: 1500 });
    else setTimeout(markIdle, 300);
    return disposeTools;
  });

  // Daily feed knock — once per org-local day (see maybeRequestDailyKnock).
  $effect(() => {
    const orgId = (page.data as { activeOrgId?: string })?.activeOrgId;
    if (orgId && !simulation.active) void maybeRequestDailyKnock(orgId);
  });

  // Re-sync hosts whenever the authoritative list lands or changes.
  // loadHosts() also runs from the ROOT layout, but that fires before this
  // (app) layout's data exists — so it used to initialise activeHostId from an
  // empty list and never re-run, leaving the picker showing "Add host" (and a
  // stale cached subset) until the user happened to visit a route that called
  // it again. Keyed on the server list so it re-runs on org switch too.
  $effect(() => {
    const servers = (page.data as { hosts?: { servers?: unknown[] } })?.hosts?.servers;
    if (servers)
      untrack(() => {
        loadHosts();
        if (hostsState.activeChannel === 'dev' && hostsState.devGatewayPickRejected) {
          wsDisconnect({ persistWorkshop: false });
        }
      });
  });

  // The shell owns the page's one <main>; PageShell reads this and renders a plain block.
  setContext(MAIN_LANDMARK, true);
  /** Focus the content directly: the router treats a bare hash link as a navigation. */
  function skipToContent(event: MouseEvent) {
    event.preventDefault();
    document.getElementById('main-content')?.focus();
  }
</script>

<!-- The module singleton is one tab's cache; on the server every render gets its own (no cross-org entries). -->
<QueryClientProvider client={browser ? queryClient : new QueryClient()}>
  <!-- First focusable element on every signed-in page (spec 151). Visible only on focus. -->
  <a class="skip-link" href="#main-content" onclick={skipToContent}>
    {a11yMessages.a11y_skip_to_content()}
  </a>
  <AppViewport density={density.mode} class="hub-shell-viewport">
    <div
      data-part="primary-shell"
      class="relative flex flex-1 min-w-0 min-h-0 overflow-clip text-foreground"
    >
      {#if !immersive}
        <Sidebar />
      {/if}
      <!-- overflow-clip, not hidden: a hidden box is still scrollable programmatically, so a
           focus()/scrollIntoView on a wide row shifted the whole shell (sidebar off-screen). -->
      <div class="shell-main flex flex-col flex-1 min-w-0 min-h-0 overflow-clip">
        <Topbar />
        <div
          bind:this={viewport}
          data-part="route-viewport"
          class="flex-1 min-h-0 overflow-y-auto overscroll-contain"
        >
          <!-- A guarded screen shown from its last copy stays read-only until the copy refreshes.
               TODO(handoff): spec 205 FR-001 (frame and skeleton before page data) is not built:
               streaming /pos page data would outlive the shared org transaction
               (hooks.server.ts ambientOrgTxHandle). Ledger: minion-meta
               proposals/2026-12-16-hub-load-speed-a-open-ends.md. -->
          <main
            id="main-content"
            tabindex="-1"
            class="h-full min-h-0 flex flex-col"
            inert={screenCacheState.guarded}
            aria-busy={screenCacheState.guarded}
          >
            <!-- Spec 045: an admin-only page reached by URL renders nothing for anyone else. -->
            {#if !adminOnlyUrlHidden(page.url.pathname)}
              {@render children()}
            {/if}
          </main>
        </div>
      </div>
    </div>
  </AppViewport>

  <SimulationFrame state={simulation} />
  <AuthorityRetirement active={authorityRetiring} />
  {#if !authorityRetiring}
    <GlobalDropTarget />
    <RecordPeek />
    {#if !simulation.active}<AssistGuide />{/if}
  {/if}

  {#if idleReady && !authorityRetiring}
    {#if !simulation.active && hasFeature('ai.chat')}
      {#await import('$lib/components/layout/FloatingAssistant.svelte') then { default: FloatingAssistant }}
        <FloatingAssistant />
      {/await}
    {/if}
    {#await import('$lib/components/layout/CommandPalette.svelte') then { default: CommandPalette }}
      <CommandPalette />
    {/await}
    {#if !simulation.active}
      {#await import('$lib/components/sessions/LiveRunWidget.svelte') then { default: LiveRunWidget }}
        <LiveRunWidget />
      {/await}
    {/if}
    {#await import('$lib/components/layout/ShortcutsOverlay.svelte') then { default: ShortcutsOverlay }}
      <ShortcutsOverlay />
    {/await}
    {#await import('$lib/components/layout/GNav.svelte') then { default: GNav }}
      <GNav />
    {/await}
  {/if}

  {#if import.meta.env.DEV && !authorityRetiring}
    {#await import('@tanstack/svelte-query-devtools') then { SvelteQueryDevtools }}
      <!-- bottom-left, not the (default) bottom-right: FloatingAssistant's docked pill
           lives in that corner and the two floating buttons visually collide there in
           dev/QA (devtools paints over the pill; pointer events still correctly reach
           the pill — a paint/layer-order issue, not a stacking-context one). Dev-only,
           never shipped to prod. -->
      <SvelteQueryDevtools buttonPosition="bottom-left" />
    {/await}
  {/if}
</QueryClientProvider>

<style>
  /* Off-screen until it takes keyboard focus; then it sits over the shell's top-left corner
     without moving the layout. */
  .skip-link {
    position: fixed;
    top: var(--space-2);
    left: var(--space-2);
    z-index: var(--layer-command);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-md);
    background: var(--color-surface-1);
    color: var(--color-text-primary);
    border: 1px solid var(--color-border);
    font-size: var(--font-size-body);
    font-weight: var(--font-weight-medium);
    text-decoration: none;
    transform: translateY(calc(-100% - var(--space-4)));
  }
  .skip-link:focus {
    transform: none;
    outline: 2px solid var(--color-focus-ring);
    outline-offset: 2px;
  }
  /* A programmatic focus target, not a control: no ring around the whole page. */
  main:focus {
    outline: none;
  }
</style>
