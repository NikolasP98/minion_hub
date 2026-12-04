/**
 * Deep link (spec 139, inbox "Por reconfirmar"): `?booking=<id>` opens that
 * appointment once, then is removed from the address with a shallow replace
 * (so a later date move does not reopen it). Lifted unchanged from
 * `/scheduling/calendar/PageBody.svelte` so both calendars read it; links are
 * built by `bookingHref()`.
 *
 * Call it during component init (it owns an `$effect`).
 */
import { untrack } from 'svelte';

export interface BookingDeepLinkConfig {
  /** The page's search params — e.g. `() => page.url.searchParams`. */
  searchParams: () => URLSearchParams;
  /** Open the drawer on this appointment — e.g. `(id) => (detailId = id)`. */
  open: (id: string) => void;
  /** Write the URL WITHOUT a navigation — e.g.
   *  `(params) => replaceState(\`?${params}\`, page.state)`. */
  replaceUrl: (params: URLSearchParams) => void;
}

export function readBookingDeepLink(config: BookingDeepLinkConfig): void {
  let deepLinkRead = false;
  $effect(() => {
    if (deepLinkRead) return;
    deepLinkRead = true;
    const id = config.searchParams().get('booking');
    if (!id) return;
    untrack(() => config.open(id));
    const timer = setTimeout(() => {
      try {
        const params = new URLSearchParams(config.searchParams());
        params.delete('booking');
        config.replaceUrl(params);
      } catch {
        // The router may not be started yet: the address keeps `booking=` (cosmetic; it is read once).
      }
    }, 0);
    return () => clearTimeout(timer);
  });
}
