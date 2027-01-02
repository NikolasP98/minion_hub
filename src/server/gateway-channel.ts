/**
 * The caller's selected BUILD CHANNEL, ambient for the current request.
 *
 * Spec §D4 says a human picks the channel and the system picks the instance —
 * which only holds if the server knows which channel the human picked. The
 * browser's pick lives in sessionStorage (§D3), so it is invisible server-side;
 * the client mirrors it into a session cookie and this module carries it down
 * to `resolveCredentialsForUser` without threading a parameter through every
 * one of the dozens of `gatewayCallAsUser` call sites.
 *
 * `AsyncLocalStorage` (already used by `$server/db/pg-client`) is what makes
 * that safe under concurrent requests — a module-level variable would leak one
 * user's channel into another's request.
 *
 * The default is `'prd'` and there is no path that defaults to `'dev'`: an
 * absent, malformed, or unknown cookie reads as `'prd'`, and asking for a
 * channel the org has no row for fails closed in `listChannelCandidates`
 * rather than falling back to the other channel.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { GatewayChannel } from './services/gateway.pg.service';

const store = new AsyncLocalStorage<{
  channel: GatewayChannel;
  devGatewayId: string | null;
  authority?: () => { orgId: string | null; isAdmin: boolean };
}>();

/** The channel this request selected, or `'prd'`. Never `'dev'` by accident. */
export function currentBuildChannel(): GatewayChannel {
  return store.getStore()?.channel ?? 'prd';
}

export function currentDevGatewayPick(orgId: string | null): string | null {
  const request = store.getStore();
  const authority = request?.authority?.();
  return authority?.isAdmin && authority.orgId === orgId ? (request?.devGatewayId ?? null) : null;
}

export function currentGatewayOrganization(): string | null {
  return store.getStore()?.authority?.().orgId ?? null;
}

export function runWithBuildChannel<T>(
  channel: GatewayChannel,
  fn: () => T,
  devGatewayId: string | null = null,
  authority?: () => { orgId: string | null; isAdmin: boolean },
): T {
  return store.run(
    { channel, devGatewayId: channel === 'dev' ? devGatewayId : null, authority },
    fn,
  );
}
