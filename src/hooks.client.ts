import type { HandleClientError } from '@sveltejs/kit';
import { version } from '$app/environment';
import { navigating } from '$app/state';
// Use static (build-time inlined) public env, not dynamic. Dynamic public env
// reads `globalThis.__sveltekit_<hash>.env` at runtime, which throws on the
// client when a deploy serves a server/client build with mismatched hashes.
import { PUBLIC_POSTHOG_KEY, PUBLIC_POSTHOG_HOST } from '$env/static/public';
import { isStaleChunkError, shouldReloadForStaleChunk } from '$lib/analytics/stale-chunk';
import { track } from '$lib/analytics/track';
import { installDevGatewayRequestScope } from '$lib/dev-gateway-selection';
import { installScreenCache } from '$lib/shell/screen-cache.svelte';
import { shouldSkipFinancePreload } from '$lib/nav/alias-reroute';

function analyticsEnabled(): boolean {
  // A locally served production build can have a real key too.
  if (import.meta.env.DEV || import.meta.env.VITE_DESKTOP || !PUBLIC_POSTHOG_KEY) return false;
  const host = window.location.hostname.replace(/\.$/, '');
  return (
    host !== 'localhost' &&
    !host.endsWith('.localhost') &&
    host !== '[::1]' &&
    !/^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

export function init() {
  // Before the router's first data request (spec hub load speed F1/F2).
  installScreenCache();
  installDevGatewayRequestScope();
  // Capture before the router's hover/tap handlers, including dynamically added links.
  const guardFinancePreload = (event: Event) => {
    const anchor = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
    if (
      anchor?.origin === location.origin &&
      anchor.getAttribute('data-sveltekit-preload-data') !== 'off' &&
      shouldSkipFinancePreload(anchor.pathname)
    ) {
      anchor.setAttribute('data-sveltekit-preload-data', 'off');
    }
  };
  for (const event of ['mousemove', 'mousedown', 'touchstart']) {
    document.addEventListener(event, guardFinancePreload, { capture: true, passive: true });
  }
  if (!analyticsEnabled()) return;

  // Defer to first idle: posthog-js is ~213KB and has no business on the
  // boot-critical path. The initial $pageview is captured here on init since
  // the afterNavigate hook in +layout.svelte fires before posthog exists.
  const start = async () => {
    const posthog = (await import('posthog-js')).default;

    posthog.init(PUBLIC_POSTHOG_KEY, {
      api_host: `${window.location.origin}/ingest`,
      ui_host: PUBLIC_POSTHOG_HOST,
      defaults: '2026-01-30',
      capture_exceptions: true,
      // Disable PostHog's history.pushState/replaceState monkey-patch. SvelteKit's
      // router warns about direct history manipulation, and PostHog's default
      // `'history_change'` pageview tracker triggers that warning on every nav.
      // We capture pageviews manually via `afterNavigate` in `+layout.svelte`.
      capture_pageview: false,
      capture_pageleave: 'if_capture_pageview',
      // Own web vitals in code — remote-config-only capture silently degrades
      // (idle-deferred init loses buffered entries) and can be toggled off
      // project-side without any trace in the repo.
      capture_performance: { web_vitals: true },
      // Clinics show patient data on every screen (Ley 29733 health data, Reglamento art. 46.4):
      // replay keeps layout, clicks, page loads and timings, but never page text or typed
      // values, and autocapture drops element text. Console logs can echo record data, so they
      // are not recorded. Set here so a project-side toggle cannot turn masking back off.
      session_recording: { maskAllInputs: true, maskTextSelector: '*' },
      mask_all_text: true,
      enable_recording_console_log: false,
    });
    // Expose for browser console debugging
    (window as Window & { posthog?: typeof posthog }).posthog = posthog;
    posthog.capture('$pageview');
  };
  if ('requestIdleCallback' in window) requestIdleCallback(() => void start(), { timeout: 3000 });
  else setTimeout(() => void start(), 1000);
}

// While preloading route data, SvelteKit passes a serialized server error node
// rather than an Error. Its outer hook status can be 500 even for a 4xx node.
function isRouteDataError(
  error: unknown,
): error is { type: 'error'; error: unknown; status?: unknown } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    error.type === 'error' &&
    'error' in error
  );
}

export const handleError: HandleClientError = async ({ error, status, message, event }) => {
  const routeDataError = isRouteDataError(error) ? error : undefined;
  const dataStatus = routeDataError?.status;
  if (
    typeof dataStatus === 'number' &&
    Number.isInteger(dataStatus) &&
    dataStatus >= 400 &&
    dataStatus < 600
  ) {
    status = dataStatus;
  }
  // Surface the real cause in the console — PostHog capture alone made prod
  // failures undiagnosable (error page with zero local signal).
  console.error('[handleError]', status, message, error);
  if (status === 404 || (routeDataError && status >= 400 && status < 500))
    return { message, status };

  // SvelteKit gives ordinary TypeErrors a generic hook message. Read the
  // actual cause, before touching the optional (also lazy-loaded) SDK.
  const chunkMessage = error instanceof Error ? error.message : message;
  if (!routeDataError && isStaleChunkError(chunkMessage)) {
    try {
      const { url } = event;
      const currentDocument = url.href === location.href;
      // Never discard the current screen because a speculative hover failed.
      const acceptedNavigation = navigating.to?.url?.href === url.href;
      if (
        (currentDocument || acceptedNavigation) &&
        url.origin === location.origin &&
        navigator.onLine !== false &&
        shouldReloadForStaleChunk(version, sessionStorage)
      ) {
        if (analyticsEnabled()) track('app_chunk_reload', { status });
        if (currentDocument) location.reload();
        else location.assign(url.href);
      }
    } catch {
      // Storage access or document navigation may be blocked. Keep Kit's
      // normal error handling, and never reload without a persisted guard.
    }
    return { message, status };
  }

  if (analyticsEnabled()) {
    try {
      const posthog = (await import('posthog-js')).default;
      // For a serialized response, report its category, not the potentially
      // sensitive response body, target params, or target URL.
      const exception = routeDataError ? new Error('SvelteKit route data request failed') : error;
      posthog.captureException(exception, { status, route: event.route.id });
    } catch {
      // A failing analytics SDK must not replace the application error.
    }
  }
  return { message, status };
};
