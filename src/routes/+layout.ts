import { isClinicPrivatePath } from '$lib/clinic/privacy';
import { browser, dev } from '$app/environment';

// D-07: skip Vercel telemetry in desktop mode
// Use void IIFE to avoid top-level await (not supported in browser ES2020 targets)
// Sole injection point — +layout.svelte used to inject a second copy eagerly.
// Browser only: this module also loads on the server for the server-rendered routes below.
if (browser && !import.meta.env.VITE_DESKTOP && !isClinicPrivatePath(location.pathname)) {
  void (async () => {
    const [{ injectAnalytics }, { injectSpeedInsights }] = await Promise.all([
      import('@vercel/analytics/sveltekit'),
      import('@vercel/speed-insights/sveltekit'),
    ]);
    if (isClinicPrivatePath(location.pathname)) return;
    injectAnalytics({ mode: dev ? 'development' : 'production' });
    injectSpeedInsights();
  })();
}

// Browser-rendered by default. Server rendering is opted into per route (spec F5 pilot:
// `/pos/appointments` and `/pos/sell` export `ssr = true`); every layout above them must stay
// SSR-safe — browser globals in onMount/effects only, no module state written while rendering.
// TODO(handoff): widen route by route; see minion-meta proposal
// proposals/2026-11-22-hub-first-document-ssr.md.
export const ssr = false;
export const prerender = false;
