<script lang="ts">
  import { crossesClinicPrivacyBoundary, isClinicPrivatePath } from '$lib/clinic/privacy';
  import { canonicalPath } from '$lib/canonical-path';
  import '../app.css';
  import { getBranding } from '$lib/branding.svelte';
  import { onMount, onDestroy, untrack } from 'svelte';
  import { goto, afterNavigate, beforeNavigate, onNavigate } from '$lib/navigation';
  import { page, navigating, updated } from '$app/state';
  import { ParaglideJS } from '@inlang/paraglide-sveltekit';
  import { i18n } from '$lib/i18n';
  import ParticleCanvas from '$lib/components/layout/ParticleCanvas.svelte';
  import BgPattern from '$lib/components/decorations/BgPattern.svelte';
  import { theme, applyTheme } from '$lib/state/ui/theme.svelte';
  import { bugReporter } from '$lib/state/ui/bug-reporter.svelte';
  import { crtConfig } from '$lib/state/ui/crt-config.svelte';
  import { ui } from '$lib/state/ui/ui.svelte';
  import { phone, syncPhoneCookie } from '$lib/state/ui/phone.svelte';
  import { conn } from '$lib/state/gateway/connection.svelte';
  import { loadHosts, hostsState } from '$lib/state/features/hosts.svelte';
  import { wsConnect } from '$lib/services/gateway.svelte';
  import { userState } from '$lib/state/features/user.svelte';
  import { type Snippet } from 'svelte';
  import type { LayoutData } from './$types';
  import { locale } from '$lib/state/ui/locale.svelte';
  import { loadAndApplyServerPreferences } from '$lib/state/ui/preference-sync.svelte';
  import { installInterceptor } from '$lib/utils/console-interceptor';
  import { notifyNewVersion } from '$lib/state/ui/new-version';
  import { createActionRuntime } from '$lib/services/actions/runtime.svelte';
  import { provideActions } from '$lib/services/actions/context';
  import { createNavigationTracker } from '$lib/services/actions/navigation';
  import FinanceSyncMonitor from '$lib/components/finance/FinanceSyncMonitor.svelte';
  import DesktopTitlebar from '$lib/components/layout/DesktopTitlebar.svelte';
  import GlobalActivity from '$lib/components/layout/GlobalActivity.svelte';
  import { navigationAction } from '$lib/services/actions/navigation';
  import { refreshServedScreen } from '$lib/shell/screen-cache.svelte';

  // Vercel telemetry (analytics + speed insights) is injected lazily from
  // +layout.ts — it was previously ALSO injected here, double-loading the
  // analytics script eagerly in the shell bundle.

  // `data` (LayoutData) is consumed via `page.data` getters in userState; we
  // don't need it directly in this component.
  let { children }: { data: LayoutData; children: Snippet } = $props();

  const actions = provideActions(createActionRuntime());
  const navigationActivity = createNavigationTracker(actions);
  onDestroy(() => {
    navigationActivity.dispose();
    actions.dispose();
  });

  $effect(() => syncPhoneCookie(phone.current));

  // A screen shown from its last copy refreshes in place; the activity bar shows it is updating.
  afterNavigate((nav) => {
    const refresh = refreshServedScreen(nav.to?.url);
    if (refresh) actions.start(navigationAction, refresh);
  });

  const isVoxelized = $derived(theme.preset.id === 'voxelized');

  // Deferred shell chrome (Toaster, HostsOverlay): mounted after first idle so
  // their chunks — and the paraglide messages chunk they pull — stay off the
  // boot-critical path. Toasts fired before mount queue in the zag store.
  let idleReady = $state(false);

  // userState now derives from `page.data` via getters — no rune hydration
  // needed. Server load + `invalidate('app:user')` is the single refresh path.

  // Manual PostHog pageview capture. We disabled the default history-patch
  // capture (`capture_pageview: false` in hooks.client.ts) to silence the
  // SvelteKit "Avoid using history.pushState(...)" router warning.
  if (!import.meta.env.VITE_DESKTOP) {
    // SPA navigation timing: ssr=false means web vitals only cover hard loads —
    // this event is the only latency signal for client-side navs (route id +
    // duration from nav start to afterNavigate, i.e. data loaded + DOM updated).
    let navStartedAt = 0;
    beforeNavigate((nav) => {
      if (
        !nav.willUnload &&
        nav.to &&
        crossesClinicPrivacyBoundary(nav.from?.url ?? null, nav.to.url)
      ) {
        nav.cancel();
        if (nav.type === 'popstate') location.replace(nav.to.url.href);
        else location.assign(nav.to.url.href);
        return;
      }
      // Deploy-skew escape hatch: once _app/version.json reports a newer
      // build (kit.version.pollInterval), turn the next client-side nav into
      // a full-page load so this tab stops running stale code. Without this,
      // a long-lived SPA tab never receives deployed fixes.
      if (updated.current && nav.to?.url && !nav.willUnload) {
        nav.cancel();
        location.href = nav.to.url.href;
        return;
      }
      navStartedAt = performance.now();
    });
    afterNavigate((nav) => {
      if (isClinicPrivatePath(nav.to?.url.pathname ?? location.pathname)) return;
      const ph = (
        window as Window & {
          posthog?: { capture: (e: string, p?: Record<string, unknown>) => void };
        }
      ).posthog;
      ph?.capture('$pageview');
      if (nav.type !== 'enter' && navStartedAt > 0) {
        ph?.capture('nav_timing', {
          route: nav.to?.route.id ?? null,
          duration_ms: Math.round(performance.now() - navStartedAt),
          nav_type: nav.type,
        });
        navStartedAt = 0;
      }
    });
  }

  // Ask once to reload when a newer build is deployed; never reload by itself.
  $effect(() => {
    if (updated.current) untrack(notifyNewVersion);
  });

  onMount(async () => {
    installInterceptor();

    const markIdle = () => (idleReady = true);
    if ('requestIdleCallback' in window) requestIdleCallback(markIdle, { timeout: 1500 });
    else setTimeout(markIdle, 300);

    const current = canonicalPath(page.url.pathname);
    // Public auth-flow pages (sign-in, forgot-password, recovery-link
    // landing) must render for a signed-out visitor — mirrors the
    // UNPROTECTED_PREFIXES SSR gate in hooks.server.ts. Without this
    // exemption, `/login/forgot` and `/auth/reset` would bounce straight
    // back to `/login` before the user can use them.
    const isPublicAuthPage =
      current === '/login' ||
      current.startsWith('/login/') ||
      current.startsWith('/auth/') ||
      current.startsWith('/book/') ||
      current.startsWith('/d/') ||
      current === '/invite/accept';

    if (!userState.user) {
      if (!isPublicAuthPage) {
        const redirectParam = current !== '/' ? `?redirectTo=${encodeURIComponent(current)}` : '';
        goto(`/login${redirectParam}`, { replaceState: true });
      }
      return;
    }

    // Independent server calls — sequential awaits here cost a full serial
    // RTT each before the gateway WS could even start connecting.
    await Promise.all([loadAndApplyServerPreferences(), loadHosts()]);
    if (hostsState.activeHostId) wsConnect();
  });

  // Observe the early read phase: onNavigate runs AFTER server loads complete.
  // Root context survives route changes; principal/org/host changes fence old reads.
  $effect(() => {
    const scope = JSON.stringify([userState.user?.id, userState.orgId, hostsState.activeHostId]);
    const complete = navigating.to && !navigating.willUnload ? navigating.complete : null;
    untrack(() => {
      actions.setScope(scope);
      navigationActivity.sync(complete);
    });
  });

  $effect(() => {
    applyTheme(theme.preset, theme.accent.value);
  });

  $effect(() => {
    if (theme.preset.id === 'crt') {
      crtConfig.apply();
    } else {
      crtConfig.cleanup();
    }
  });

  // View transitions (spec 2026-09-28 "table open modes"): cross-fade every
  // navigation, and let a shared `view-transition-name` (record-peek — see
  // `RecordPeek.svelte` and `[data-archetype="record-detail"]` in app.css)
  // morph the peek panel into the full record page on Expand. Guarded by
  // feature support + reduced-motion; SvelteKit awaits `nav.complete` before
  // resolving so the DOM update lands inside the transition's "new" snapshot.
  onNavigate((nav) => {
    if (
      !document.startViewTransition ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;
    return new Promise((resolve) => {
      const vt = document.startViewTransition(async () => {
        resolve();
        await nav.complete;
      });
      // A navigation that starts while this one is animating aborts the
      // transition; its `ready`/`finished` promises reject with
      // InvalidStateError — expected, not an error worth an unhandled rejection.
      vt.ready.catch(() => {});
      vt.finished.catch(() => {});
    });
  });
</script>

<!-- Fallback browser title (spec 151): any page or PageHeader title is deeper and wins. -->
<svelte:head><title>{getBranding().fullName}</title></svelte:head>

<ParaglideJS {i18n} languageTag={locale.current}>
  {#if isVoxelized && canonicalPath(page.url.pathname) !== '/login'}
    {#await import('$lib/components/decorations/VoxelShader.svelte') then { default: VoxelShader }}
      <VoxelShader />
    {/await}
  {/if}
  {#if !isVoxelized}
    <ParticleCanvas />
  {/if}
  {#if canonicalPath(page.url.pathname) !== '/login' && !isVoxelized}
    <BgPattern />
  {/if}
  {#if idleReady}
    {#await import('$lib/components/layout/Toaster.svelte') then { default: Toaster }}
      <Toaster />
    {/await}
  {/if}
  {#if bugReporter.phase !== 'idle'}
    {#await import('$lib/components/layout/BugReporter.svelte') then { default: BugReporter }}
      <BugReporter />
    {/await}
  {/if}

  <FinanceSyncMonitor
    {actions}
    scope={JSON.stringify([userState.user?.id, userState.orgId, hostsState.activeHostId])}
    enabled={!!userState.user}
  />
  <GlobalActivity {actions} connecting={conn.connecting} />

  <!-- No {#key} here: keying on the module segment remounted the whole (app) shell
       (sidebar, assistant, palette) on every module switch; onNavigate's view
       transition already cross-fades the content. -->
  <div class="root-shell">
    <DesktopTitlebar />
    <div class="root-content">{@render children()}</div>
  </div>

  {#if ui.overlayOpen}
    {#await import('$lib/components/hosts/HostsOverlay.svelte') then { default: HostsOverlay }}
      <HostsOverlay />
    {/await}
  {/if}
</ParaglideJS>

<style>
  .root-shell {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    min-height: 0;
  }
  .root-shell :global([data-component='app-viewport']) {
    height: 100%;
  }
  .root-content {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
</style>
