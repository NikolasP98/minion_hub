import { invalidateAll } from '$app/navigation';
import { page } from '$app/state';
import { setPluginEnabled } from '$lib/state/plugin-nav.svelte';

/**
 * Spec 168 owner rule: with WhatsApp switched off for the organisation the Hub shows no
 * WhatsApp settings, pairing, diagnostics, chats or composers. The (app) layout reads the
 * persisted switch once (`whatsappEnabled`); every client surface asks here. Absent reads
 * as on, the switch's own default.
 */
export function whatsappOn(): boolean {
  return (page.data as { whatsappEnabled?: boolean }).whatsappEnabled !== false;
}

/**
 * Another tab, or another admin, may flip the switch. When this tab becomes visible or
 * focused it asks `/api/plugins/whatsapp-switch` and, only if the answer differs from what
 * it rendered with, reloads its data (layout and page loads) without a browser reload.
 * The tab where the admin clicks the toggle invalidates `app:plugins` directly.
 * TODO(handoff): no push — a tab that never loses focus keeps the old switch until its next
 * focus, or until its own reads answer 404 / leave WhatsApp out (dock 60 s, page 15 s).
 * Meta: proposals/2026-12-10-whatsapp-page-s1-open-ends.md §8.
 */
export function watchWhatsAppSwitch(): () => void {
  let inFlight = false;
  const check = async () => {
    if (document.visibilityState !== 'visible' || inFlight) return;
    inFlight = true;
    try {
      const res = await fetch('/api/plugins/whatsapp-switch', { cache: 'no-store' });
      if (!res.ok) return;
      const { enabled } = (await res.json()) as { enabled?: unknown };
      if (typeof enabled !== 'boolean' || enabled === whatsappOn()) return;
      setPluginEnabled('whatsapp', enabled);
      await invalidateAll();
    } catch {
      // Offline or signed out: the routes and reads still gate on their own.
    } finally {
      inFlight = false;
    }
  };
  document.addEventListener('visibilitychange', check);
  window.addEventListener('focus', check);
  return () => {
    document.removeEventListener('visibilitychange', check);
    window.removeEventListener('focus', check);
  };
}
