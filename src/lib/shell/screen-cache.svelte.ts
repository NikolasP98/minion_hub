import type { BeforeNavigate } from '@sveltejs/kit';
import { invalidate } from '$app/navigation';
import * as m from '$lib/paraglide/messages';
import { toastWarning } from '$lib/state/ui/toast.svelte';
import { ScreenCache } from './screen-cache';

declare global {
  interface Window {
    /** Started by app.html (spec F1); handed to the router's first matching data request. */
    __hubBootData?: { url: string; response: Promise<Response> };
  }
}

let cache: ScreenCache | null = null;
let refreshToken = 0;
/** The refresh (by token) whose request failed and left its copy on screen. */
let staleToken = 0;

export const screenCacheState = $state({
  /** A guarded screen shows a copy: the route content is read-only until it refreshes. */
  guarded: false,
});

/** Called once from hooks.client `init`, before the router's first data request. */
export function installScreenCache(): void {
  if (cache || typeof window === 'undefined') return;
  const boot = window.__hubBootData ?? null;
  delete window.__hubBootData;
  // A write in any tab of this browser empties every tab's copies (org switch, login, sale…).
  const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('hub-screen-cache') : null;
  cache = new ScreenCache(window.fetch.bind(window), () => new URL(window.location.href), {
    boot,
    onWrite: () => tabs?.postMessage('clear'),
    onStale: () => {
      staleToken = refreshToken;
      toastWarning(m.screenCache_staleTitle(), m.screenCache_staleBody());
    },
  });
  if (tabs) tabs.onmessage = () => cache?.clear();
  window.fetch = cache.fetch;
}

/** Logout, role-simulation transitions: forget every copy now. */
export function clearScreenCache(): void {
  cache?.clear();
}

export function screenCacheBeforeNavigate(nav: BeforeNavigate): void {
  cache?.allowPopstate(nav.type === 'popstate' ? (nav.to?.url ?? null) : null);
  nav.complete.catch(() => cache?.allowPopstate(null));
}

/** After a navigation that was shown from a copy, refresh the copied nodes in place. A copy whose
 *  refresh failed keeps a guarded screen read-only until the next navigation. */
export function refreshServedScreen(to: URL | null | undefined): Promise<void> | null {
  const token = ++refreshToken;
  screenCacheState.guarded = false;
  cache?.allowPopstate(null);
  const copy = to ? cache?.takeServed(to) : null;
  if (!copy) return null;
  screenCacheState.guarded = copy.guard;
  return invalidate((url) => copy.deps.has(url.href)).finally(() => {
    if (token === refreshToken && staleToken !== token) screenCacheState.guarded = false;
  });
}
