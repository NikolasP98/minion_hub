import { invalidateAll } from '$app/navigation';
import { page } from '$app/state';
import { setPluginEnabled } from '$lib/state/plugin-nav.svelte';
import { deriveOrigin } from '$lib/utils/event-origin';
import { hostsState } from '$lib/state/features/hosts.svelte';

/**
 * Spec 168 owner rule: with WhatsApp switched off for the organisation the Hub shows no
 * WhatsApp settings, pairing, diagnostics, chats or composers. The (app) layout reads the
 * persisted switch once (`whatsappEnabled`); every client surface asks here. Absent reads
 * as on, the switch's own default.
 */
export function whatsappOn(): boolean {
  return (page.data as { whatsappEnabled?: boolean }).whatsappEnabled !== false;
}

/** Monotonic across watchers: only the newest read may change this tab. */
let latestRead = 0;

export function channelShown(channel: string): boolean {
  return channel !== 'whatsapp' || whatsappOn();
}

export function sessionShown(sessionKey: string): boolean {
  return channelShown(deriveOrigin(sessionKey).channel);
}

export const WHATSAPP_SWITCH_RECHECK_MS = 30_000;

function switchScope() {
  if (isWhatsAppPage404()) return '';
  const snapshot = page.data as {
    activeOrgId?: string | null;
    whatsappSwitchGatewayId?: string | null;
  };
  const params = new URLSearchParams();
  if (snapshot.activeOrgId) params.set('orgId', snapshot.activeOrgId);
  if (hostsState.activeChannel) params.set('buildChannel', hostsState.activeChannel);
  if (snapshot.whatsappSwitchGatewayId !== undefined)
    params.set('gatewayId', snapshot.whatsappSwitchGatewayId ?? '');
  return params.toString();
}

export function isWhatsAppPage404() {
  return page.status === 404 && /\/channels\/whatsapp\/?$/.test(page.url?.pathname ?? '');
}

async function readSwitch(scope: string): Promise<boolean | 'scope_changed' | null> {
  const res = await fetch(`/api/plugins/whatsapp-switch?${scope}`, { cache: 'no-store' });
  const body = (await res.json().catch(() => null)) as { enabled?: unknown; code?: unknown } | null;
  if (res.ok) return typeof body?.enabled === 'boolean' ? body.enabled : null;
  if (res.status === 409 && body?.code === 'switch_scope_changed') return 'scope_changed';
  return res.status === 404 && body?.code === 'plugin_disabled' ? false : null;
}

/**
 * Recheck on focus and while visible, even when message Realtime is healthy.
 * Keep one request in flight and discard replies when the rendered scope or switch moves.
 * TODO(handoff): publish the switch as a per-viewer hint to eliminate the visible-page
 * recheck delay. See minion-meta proposals/2026-12-10-whatsapp-page-s1-open-ends.md §8.
 */
export function watchWhatsAppSwitch(): () => void {
  let busy = false;
  let again = false;
  let retriedPage404 = false;
  const check = async () => {
    if (document.visibilityState !== 'visible') return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        const read = ++latestRead;
        const scope = switchScope();
        const previous = whatsappOn();
        const enabled = await readSwitch(scope);
        if (read !== latestRead) return;
        if (scope !== switchScope() || previous !== whatsappOn()) again = true;
        else if (enabled !== null) {
          const page404 = isWhatsAppPage404();
          if (!enabled || !page404) retriedPage404 = false;
          const reopen = enabled === true && page404 && !retriedPage404;
          if (reopen) retriedPage404 = true;
          if (reopen || (enabled !== previous && !(enabled === false && page404))) {
            await invalidateAll();
            if (read === latestRead && scope === switchScope())
              setPluginEnabled('whatsapp', whatsappOn());
          }
        }
      } while (again);
    } catch {
      // Offline or signed out: the routes and reads still gate on their own.
    } finally {
      busy = false;
    }
  };
  document.addEventListener('visibilitychange', check);
  window.addEventListener('focus', check);
  const timer = setInterval(check, WHATSAPP_SWITCH_RECHECK_MS);
  return () => {
    latestRead++;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', check);
    window.removeEventListener('focus', check);
  };
}
