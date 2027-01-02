/**
 * The caller's selected BUILD CHANNEL, ambient for the current request.
 *
 * Spec §D4 says a human picks the channel and the system picks the instance —
 * which only holds if the Hub knows which channel the human picked. The browser
 * writes a session cookie. After identity resolution a cookie-less request in a
 * DEV-only organization uses DEV, as the browser did before.
 *
 * AsyncLocalStorage keeps the choice isolated across concurrent requests. Calls
 * outside a request default to PRD unless explicitly scoped to another channel.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { GatewayChannel } from './services/gateway.pg.service';

const store = new AsyncLocalStorage<{
  channel: GatewayChannel;
  devGatewayId: string | null;
  authority?: () => { orgId: string | null; isAdmin: boolean };
}>();

/** The channel selected for this request, or PRD outside a request. */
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
