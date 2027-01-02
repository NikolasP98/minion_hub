import { rejectSimulatedDelegation } from '$server/auth/effective-authority';
/**
 * Server-side one-shot gateway RPC helper.
 *
 * Hub's primary gateway client (`src/lib/services/gateway.svelte.ts`) is a
 * Svelte 5 rune store and only usable from the browser. SSR loaders need a
 * pure node-side path, so this module opens a transient WebSocket, performs
 * the token-auth handshake, sends a single request, and tears down.
 *
 * Auth: backward-compat admin mode (Case 2 in `ws-jwt-auth.ts`). We pass a
 * raw operator token in the `connect` request; the gateway treats
 * token/password auth without a JWT as `role: "admin"`.
 *
 * Credentials come from the encrypted Supabase `gateway` row (per-user via
 * `user_gateway`, else system-wide), not from env vars. The
 * `OPENCLAW_GATEWAY_TOKEN` / `MINION_GATEWAY_URL` env vars remain only as
 * a one-time bootstrap fallback for fresh deployments with an empty DB.
 */
import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';

const env = process.env;

import type { PluginUiManifestOccupant } from '$lib/plugins/plugin-types';
import { hubBaseUrl } from '$server/config/urls';
import { currentBuildChannel, currentGatewayOrganization } from '$server/gateway-channel';
import type { GatewayChannel } from '$server/services/gateway.pg.service';

const DEFAULT_TIMEOUT_MS = 8000;

/** Normalise http(s) → ws(s) so callers (or DB rows) can use either. */
export function toWsUrl(raw: string): string {
  if (raw.startsWith('http://')) return 'ws://' + raw.slice('http://'.length);
  if (raw.startsWith('https://')) return 'wss://' + raw.slice('https://'.length);
  return raw;
}

/** Inverse: ws(s) → http(s) for plugin UI iframe sources. */
export function toHttpUrl(raw: string): string {
  if (raw.startsWith('ws://')) return 'http://' + raw.slice('ws://'.length);
  if (raw.startsWith('wss://')) return 'https://' + raw.slice('wss://'.length);
  return raw;
}

/** Resolve the gateway HTTP base URL (for browser-side iframe srcs etc.). */
export async function getGatewayHttpUrl(): Promise<string> {
  const { url } = await resolveCredentials();
  return toHttpUrl(url).replace(/\/+$/, '');
}

/** Resolve the gateway HTTP base URL for a specific user (per-user PG creds).
 * Pass the caller's active `orgId` (when known) to honor per-org assignment. */
export async function getGatewayHttpUrlForUser(
  profileId: string | undefined,
  orgId?: string | null,
  channel?: GatewayChannel,
): Promise<string> {
  const { url } = await resolveCredentialsForUser(profileId, orgId, channel);
  return toHttpUrl(url).replace(/\/+$/, '');
}

/**
 * Resolve gateway credentials for a specific user.
 * Priority: (org, channel) lease → PG per-user → PG system-wide → env bootstrap.
 *
 * `orgId` is the caller's ACTIVE org (optional — thread it from locals/
 * resolveAssistantPrincipal where available).
 *
 * `channel` is the BUILD CHANNEL the caller selected; omitted, it comes from the
 * request-ambient `currentBuildChannel()`, which is `'prd'` unless the browser
 * explicitly asked for `'dev'`. Every step below is channel-aware, because the
 * dev rows are the newest rows and a channel-blind pick reached them: this
 * function and the browser must land on the SAME instance (spec §D4) or the
 * client/server split that caused the all-day intermittency comes straight back.
 */
export async function resolveCredentialsForUser(
  profileId: string | undefined,
  orgId?: string | null,
  channel?: GatewayChannel,
  includeIdentity = false,
): Promise<{ url: string; token: string; gatewayId?: string }> {
  rejectSimulatedDelegation();
  const chan = channel ?? currentBuildChannel();
  if (chan === 'dev') {
    const { resolveOrgChannelCredentials } = await import('$server/services/gateway-lease.service');
    const creds = await resolveOrgChannelCredentials(orgId ?? currentGatewayOrganization(), chan);
    if (!creds) throw new Error('The selected DEV gateway is unavailable.');
    return { url: toWsUrl(creds.url), token: creds.token };
  }
  // 0. The (org, channel) lease — ONE authority for which instance serves this
  //    org on this channel, shared with the endpoint the browser connects to.
  //    Miss (org has no row for the channel) or error → fall through.
  if (orgId) {
    try {
      const lease = await import('$server/services/gateway-lease.service');
      if (includeIdentity) {
        const target = await lease.resolveOrgChannelTarget(orgId, chan);
        if (target)
          return { url: toWsUrl(target.url), token: target.token, gatewayId: target.gatewayId };
      } else {
        const creds = await lease.resolveOrgChannelCredentials(orgId, chan);
        if (creds) return { ...creds, url: toWsUrl(creds.url) };
      }
    } catch (err) {
      console.warn('[gateway-rpc] org channel lease lookup failed, falling back', err);
    }
  }
  // 1. Per-user PG lookup (new primary path).
  if (profileId && orgId) {
    try {
      const { getUserGatewayCredentials } = await import('$server/services/gateway.pg.service');
      const creds = includeIdentity
        ? await getUserGatewayCredentials(profileId, orgId, chan, true)
        : await getUserGatewayCredentials(profileId, orgId, chan);
      if (creds) return { ...creds, url: toWsUrl(creds.url) };
    } catch (err) {
      // Wave 1: catch covers both the dynamic import() and getUserGatewayCredentials().
      // A PG runtime error is currently demoted to a warn + Turso fallback — acceptable
      // for the transition period. Wave 2: split the catch so only the import() failure
      // is silenced and runtime errors propagate.
      console.warn('[gateway-rpc] PG per-user lookup failed, falling back to Turso', err);
    }
  }
  // 2. PG system-wide fallback (no per-user link or no profile context).
  try {
    const { getSystemGatewayCredentials } = await import('$server/services/gateway.pg.service');
    const creds = includeIdentity
      ? await getSystemGatewayCredentials(env.MINION_GATEWAY_PRIMARY_URL, true)
      : await getSystemGatewayCredentials(env.MINION_GATEWAY_PRIMARY_URL);
    if (creds) return { ...creds, url: toWsUrl(creds.url) };
  } catch (err) {
    console.warn('[gateway-rpc] PG system credential lookup failed, trying env fallback', err);
  }
  // 3. Bootstrap env fallback.
  const fallbackUrl = env.MINION_GATEWAY_URL ?? env.OPENCLAW_GATEWAY_URL ?? '';
  const fallbackToken = env.OPENCLAW_GATEWAY_TOKEN ?? '';
  if (!fallbackUrl) throw new Error('No gateway configured. Add a gateway in Settings → Gateways.');
  if (!fallbackToken) throw new Error('No gateway token configured.');
  return { url: toWsUrl(fallbackUrl), token: fallbackToken };
}

async function resolveCredentials(): Promise<{ url: string; token: string }> {
  return resolveCredentialsForUser(undefined);
}

/**
 * Low-level WS call with explicit credentials. Extracted so both gatewayCall
 * and gatewayCallAsUser can share the same transport logic.
 */
async function gatewayCallWithCreds<T = unknown>(
  method: string,
  params: Record<string, unknown>,
  url: string,
  token: string,
  opts: {
    timeoutMs?: number;
    onEvent?: (event: string, payload: unknown) => void;
    /**
     * Hub-signed gateway JWT (see gateway-jwt.service.ts) carrying an
     * RBAC-validated `orgId` claim. The shared operator token alone is not an
     * org-scoping credential — every hub session (browser and server) holds
     * the same token, so the gateway cannot tell them apart by token alone.
     * Passing this lets org-scoped gateway RPCs (shells.*) trust `orgId` from
     * validated connect-time identity instead of an unauthenticated param.
     */
    jwt?: string;
  } = {},
): Promise<T> {
  rejectSimulatedDelegation();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // Origin header must match an entry in gateway.controlUi.allowedOrigins so
  // minion-control-ui+ui can bypass device-auth for admin scopes. Node ws
  // omits Origin by default; we set it explicitly to the hub's public URL.
  const origin =
    env.MINION_HUB_ORIGIN ||
    (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : '') ||
    hubBaseUrl();

  return new Promise<T>((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    let settled = false;
    let connectId: string | null = null;
    let requestId: string | null = null;

    const cleanup = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = (value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    // "(request sent)" marks failures that happened AFTER the request was
    // dispatched — for restart-inducing calls (update.run, config.patch) a
    // drop/timeout at that stage usually means the gateway is restarting, not
    // that the call failed. Callers can match on it to soften the error.
    const timer = setTimeout(
      () => fail(new Error(`gateway RPC timeout${requestId ? ' (request sent)' : ''}`)),
      timeoutMs,
    );
    timer.unref?.();

    ws.on('error', (err) => {
      const cause = err instanceof Error ? err : new Error(String(err));
      fail(requestId ? new Error(`${cause.message} (request sent)`, { cause }) : cause);
    });
    ws.on('close', () =>
      fail(new Error(`gateway WS closed before response${requestId ? ' (request sent)' : ''}`)),
    );

    ws.on('message', (raw) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = frame.type;
      // Broadcast events arrive on this socket while a long call (update.run)
      // is in flight — the fleet orchestrator uses them for true progress.
      if (
        type === 'event' &&
        typeof frame.event === 'string' &&
        frame.event !== 'connect.challenge' &&
        opts.onEvent
      ) {
        try {
          opts.onEvent(frame.event, frame.payload ?? frame.data ?? null);
        } catch {
          /* observer must never break the call */
        }
      }
      if (type === 'event' && frame.event === 'connect.challenge') {
        // Send connect request (token-only auth → admin role per ws-jwt-auth.ts Case 2).
        connectId = randomUUID();
        ws.send(
          JSON.stringify({
            type: 'req',
            id: connectId,
            method: 'connect',
            params: {
              minProtocol: 3,
              maxProtocol: 3,
              client: {
                id: 'minion-control-ui',
                version: '1.0',
                platform: 'node',
                mode: 'ui',
              },
              role: 'operator',
              scopes: ['operator.admin', 'operator.read', 'operator.write'],
              caps: [],
              auth: { token },
              ...(opts.jwt ? { jwt: opts.jwt } : {}),
            },
          }),
        );
        return;
      }

      if (type === 'res' && frame.id === connectId) {
        if (frame.ok === false) {
          fail(new Error(`gateway connect failed: ${JSON.stringify(frame.error ?? frame)}`));
          return;
        }
        // Connected. Send the actual request.
        requestId = randomUUID();
        ws.send(
          JSON.stringify({
            type: 'req',
            id: requestId,
            method,
            params,
          }),
        );
        return;
      }

      if (type === 'res' && frame.id === requestId) {
        clearTimeout(timer);
        if (frame.ok === false) {
          fail(new Error(`gateway ${method} failed: ${JSON.stringify(frame.error ?? frame)}`));
          return;
        }
        succeed((frame.result ?? frame.payload ?? frame.data) as T);
      }
    });
  });
}

/**
 * Call a gateway RPC over a one-shot WebSocket and return the result.
 * Uses system-wide credentials (PG `gateway` row → env bootstrap fallback).
 */
export async function gatewayCall<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  opts: { timeoutMs?: number; channel?: GatewayChannel } = {},
): Promise<T> {
  const { url, token } = await resolveCredentialsForUser(undefined, undefined, opts.channel);
  return gatewayCallWithCreds<T>(method, params, url, token, opts);
}

/**
 * Call a gateway RPC using per-user credentials resolved from PG.
 * Falls back to system-wide Turso creds and env if no per-user row exists.
 * `opts.orgId` (the caller's active org) routes through the (org, channel)
 * lease when one exists; omitted → old chain. `opts.channel` overrides the
 * request-ambient build channel — pass it only when the call is deliberately
 * about a specific channel (fleet tooling), never to "pick a working one".
 */
export async function gatewayCallAsUser<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  profileId: string | undefined,
  opts: {
    timeoutMs?: number;
    orgId?: string | null;
    jwt?: string;
    channel?: GatewayChannel;
  } = {},
): Promise<T> {
  const { url, token } = await resolveCredentialsForUser(profileId, opts.orgId, opts.channel);
  return gatewayCallWithCreds<T>(method, params, url, token, opts);
}

type OrgRpcOptions = { timeoutMs?: number };

export type OrgGatewayRpc = {
  gatewayId: string;
  /** `legacy_server_id ?? id`: what ingest stamps on `messages.gateway_id` (spec 168). */
  serverId: string;
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: OrgRpcOptions,
  ): Promise<T>;
};

/**
 * Address only the assigned (org, channel) lease holder. Unlike AsUser, a miss
 * or a lookup error cannot fall through to user, system, or bootstrap creds.
 * Resolve once when a DB write and an RPC (or two RPCs) must use the same target.
 */
export async function resolveOrgGatewayRpc(
  orgId: string,
  channel: GatewayChannel = currentBuildChannel(),
): Promise<OrgGatewayRpc & { url: string }> {
  const gateway = await findOrgGatewayRpc(orgId, channel);
  if (!gateway)
    throw new Error(`No gateway is assigned to this organization for the ${channel} channel.`);
  return gateway;
}

/** resolveOrgGatewayRpc, but `null` when no gateway is assigned for the channel. */
export async function findOrgGatewayRpc(
  orgId: string,
  channel: GatewayChannel = currentBuildChannel(),
): Promise<(OrgGatewayRpc & { url: string }) | null> {
  rejectSimulatedDelegation();
  const { resolveOrgChannelTarget } = await import('$server/services/gateway-lease.service');
  const target = await resolveOrgChannelTarget(orgId, channel);
  if (!target) return null;
  return {
    gatewayId: target.gatewayId,
    url: target.url,
    serverId: target.serverId,
    call: <T = unknown>(method: string, params = {}, opts?: OrgRpcOptions) =>
      gatewayCallWithCreds<T>(method, params, toWsUrl(target.url), target.token, opts),
  };
}

export async function gatewayCallForOrg<T = unknown>(
  orgId: string,
  method: string,
  params: Record<string, unknown> = {},
  opts: OrgRpcOptions & { channel?: GatewayChannel } = {},
): Promise<T> {
  const gateway = await resolveOrgGatewayRpc(orgId, opts.channel);
  return gateway.call<T>(method, params, opts);
}

/**
 * Call a gateway RPC against a SPECIFIC instance by its own url + decrypted
 * token — bypasses user/org credential resolution entirely. Used by the
 * fleet-update orchestrator (spec §3.2), which already holds each gateway
 * row's own creds and must address instances individually rather than
 * whichever one resolveCredentials* would pick.
 */
export async function gatewayCallToInstance<T = unknown>(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  opts: { timeoutMs?: number; onEvent?: (event: string, payload: unknown) => void } = {},
): Promise<T> {
  return gatewayCallWithCreds<T>(method, params, toWsUrl(url), token, opts);
}

// alert-watcher is surfaced as the Triage autonomous agent, not a plugin.
const HIDDEN_PLUGIN_IDS = new Set(['alert-watcher', 'alerts']);

/**
 * Convenience: list plugin UI manifest occupants for a specific user.
 *
 * `orgId` scopes the per-plugin `orgEnabled` flag: the hub's gateway connection
 * authenticates with an admin/system token (no org claim), so the acting user's
 * org must be passed explicitly for the gateway to compute org-scoped enable
 * state. Omit for a global/unscoped view.
 */
export async function pluginsUiList(
  profileId?: string | undefined,
  orgId?: string | undefined,
  gateway?: OrgGatewayRpc,
): Promise<PluginUiManifestOccupant[]> {
  type Manifest =
    | { entries?: PluginUiManifestOccupant[]; occupants?: PluginUiManifestOccupant[] }
    | PluginUiManifestOccupant[];
  const params = orgId ? { orgId } : {};
  const res = gateway
    ? await gateway.call<Manifest>('plugins.ui.list', params)
    : await gatewayCallAsUser<Manifest>('plugins.ui.list', params, profileId, { orgId });
  const raw = Array.isArray(res) ? res : (res?.entries ?? res?.occupants ?? []);
  return raw.filter((e) => !HIDDEN_PLUGIN_IDS.has(e.pluginId));
}

export type QualifiedGatewayInput = {
  orgId: string;
  profileId: string;
  gatewayId: string;
  channel: GatewayChannel;
  endpoint: string;
  credentialRevision: string;
  version: string;
  commit: string;
  signal?: AbortSignal;
};
export type QualifiedGatewayConnection = {
  /** One request, on the authenticated and qualified socket. Reconnect is never attempted. */
  dispatch: (params: Record<string, unknown>) => Promise<unknown>;
  close: () => void;
  isConnected: () => boolean;
};

/** Exact assigned credential row. Every lookup failure propagates; no ambient fallback. */
export async function resolveStrictGatewayCredentials(
  input: QualifiedGatewayInput,
): Promise<{ url: string; token: string }> {
  const isDev = input.channel === 'dev';
  if (isDev) {
    const { resolveDevGateway } = await import('$server/services/gateway-lease.service');
    if ((await resolveDevGateway(input.orgId)).defaultTarget?.gatewayId !== input.gatewayId) {
      throw new Error('Assigned gateway credentials unavailable');
    }
  }
  const { sql } = await import('drizzle-orm');
  const { getCoreDb } = await import('$server/db/pg-client');
  const { decrypt } = await import('$server/auth/crypto');
  const { pulseHash } = await import('$server/services/pulse-action-contract');
  const [row] = await getCoreDb().execute<{
    url: string;
    token_ciphertext: string;
    token_iv: string;
  }>(sql`
    select g.url,g.token_ciphertext,g.token_iv from gateway g
    join user_gateway ug on ug.gateway_id=g.id
    ${isDev ? sql`` : sql`join gateway_lease l on l.gateway_id=g.id and l.org_id=g.org_id and l.channel=g.channel`}
    where g.id=${input.gatewayId}::uuid and g.org_id=${input.orgId}::uuid and ug.profile_id=${input.profileId}::uuid
      and g.channel=${input.channel} ${isDev ? sql`` : sql`and l.expires_at>now()`}`);
  if (
    !row ||
    row.url !== input.endpoint ||
    !row.token_ciphertext ||
    pulseHash([row.token_ciphertext, row.token_iv]) !== input.credentialRevision
  )
    throw new Error('Assigned gateway credentials unavailable');
  return {
    url: toWsUrl(row.url),
    token: row.token_iv ? decrypt(row.token_ciphertext, row.token_iv) : row.token_ciphertext,
  };
}

export async function prepareQualifiedGateway(
  input: QualifiedGatewayInput,
): Promise<QualifiedGatewayConnection> {
  if (!input.version || !/^[0-9a-f]{40}$/.test(input.commit))
    throw new Error('Gateway qualification unavailable');
  const credentials = await resolveStrictGatewayCredentials(input);
  return openQualifiedGateway(credentials, input);
}

/** Exposed for local transport contract tests; production credentials always use the strict resolver. */
export function openQualifiedGateway(
  credentials: { url: string; token: string },
  input: Pick<QualifiedGatewayInput, 'version' | 'commit' | 'signal'>,
): Promise<QualifiedGatewayConnection> {
  rejectSimulatedDelegation();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(credentials.url, {
      headers: { Origin: env.MINION_HUB_ORIGIN || hubBaseUrl() },
    });
    let connected = false;
    let consumed = false;
    let closed = false;
    let connectId: string | undefined;
    let requestId: string | undefined;
    let pending: { resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const close = () => {
      closed = true;
      connected = false;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      ws.close();
    };
    const fail = () => {
      const error = new Error('Qualified gateway connection unavailable');
      pending?.reject(error);
      pending = undefined;
      close();
      reject(error);
    };
    const onAbort = () => fail();
    timer = setTimeout(fail, DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) {
      fail();
      return;
    }
    ws.on('error', fail);
    ws.on('close', fail);
    ws.on('message', (raw) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame.type === 'event' && frame.event === 'connect.challenge' && !connectId) {
        connectId = randomUUID();
        ws.send(
          JSON.stringify({
            type: 'req',
            id: connectId,
            method: 'connect',
            params: {
              minProtocol: 3,
              maxProtocol: 3,
              client: { id: 'minion-control-ui', version: '1.0', platform: 'node', mode: 'ui' },
              role: 'operator',
              scopes: ['operator.admin', 'operator.read', 'operator.write'],
              caps: [],
              auth: { token: credentials.token },
            },
          }),
        );
      } else if (frame.type === 'res' && connectId && frame.id === connectId && !connected) {
        const hello = frame.payload ?? frame.result ?? frame.data;
        const server =
          hello && typeof hello === 'object'
            ? (hello as { server?: { version?: unknown; commit?: unknown } }).server
            : undefined;
        if (
          frame.ok !== true ||
          (hello as { type?: unknown } | null)?.type !== 'hello-ok' ||
          server?.version !== input.version ||
          server?.commit !== input.commit ||
          !/^[0-9a-f]{40}$/.test(String(server.commit))
        ) {
          fail();
          return;
        }
        connected = true;
        clearTimeout(timer);
        resolve({
          close,
          isConnected: () =>
            connected && !closed && ws.readyState === WebSocket.OPEN && !input.signal?.aborted,
          dispatch: (params) => {
            if (
              consumed ||
              closed ||
              !connected ||
              ws.readyState !== WebSocket.OPEN ||
              input.signal?.aborted
            )
              return Promise.reject(new Error('Qualified socket is no longer available'));
            consumed = true;
            requestId = randomUUID();
            return new Promise((requestResolve, requestReject) => {
              pending = { resolve: requestResolve, reject: requestReject };
              timer = setTimeout(fail, DEFAULT_TIMEOUT_MS);
              timer.unref?.();
              try {
                ws.send(
                  JSON.stringify({ type: 'req', id: requestId, method: 'cron.add', params }),
                  (error) => {
                    if (error) fail();
                  },
                );
              } catch {
                fail();
              }
            });
          },
        });
      } else if (frame.type === 'res' && requestId && frame.id === requestId && pending) {
        const waiting = pending;
        pending = undefined;
        clearTimeout(timer);
        // A negative/malformed response after admission is still conservatively indeterminate.
        if (frame.ok !== true) waiting.reject(new Error('Remote acceptance is unknown'));
        else waiting.resolve(frame.payload ?? frame.result ?? frame.data);
        close();
      }
    });
  });
}
