/**
 * Deep link (spec 139, inbox "Por reconfirmar"): `?booking=<id>` opens that
 * appointment once, then is removed from the address with a shallow replace
 * (so a later date move does not reopen it). Lifted from
 * `/scheduling/calendar/PageBody.svelte` (plus an id-format guard) so both calendars read it; links are
 * built by `bookingHref()`.
 *
 * Call it during component init (it owns an `$effect`).
 */
import { untrack } from 'svelte';

const SAFE_ID = /^[\w:-]+$/;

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
  $effect(() => {
    // Untracked: the effect runs once per mount, so only an unmount cancels the address write.
    const id = untrack(() => config.searchParams().get('booking'));
    // The id becomes an API path segment (`${apiBase}/${id}`): accept only an id's characters, so a
    // crafted link (`?booking=../..`) cannot point the drawer's fetch at another endpoint.
    if (!id || !SAFE_ID.test(id)) return;
    untrack(() => config.open(id));
    const timer = setTimeout(() => {
      try {
        // The live address, not `config.searchParams()`: SvelteKit's shallow `replaceState` does
        // not update `page.url`, so rebuilding from it would undo the phone's `view=day` write.
        const params = new URLSearchParams(location.search);
        params.delete('booking');
        config.replaceUrl(params);
      } catch {
        // The router may not be started yet: the address keeps `booking=` (cosmetic; it is read once).
      }
    }, 0);
    return () => clearTimeout(timer);
  });
}
