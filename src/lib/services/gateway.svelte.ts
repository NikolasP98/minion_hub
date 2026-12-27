import {
  claimRunFinal,
  getAcceptedRun,
  isRunCurrent,
  associateRunMessage,
  terminalRun,
} from '$lib/assistant/accepted-runs';
import { conn, setConnectError, clearConnectError } from '$lib/state/gateway/connection.svelte';
import { describeGatewayError } from '$lib/services/gateway-errors';
import { queryClient } from '$lib/query/client';
import {
  type DebugStepEvent,
  type DebugStepName,
  pushDebugStepEvent,
  pushDebugStepTimeout,
} from '$lib/state/debug';
import {
  gw,
  upsertSession,
  mergeSessions,
  clearSessions,
} from '$lib/state/gateway/gateway-data.svelte';
import {
  agentChat,
  agentActivity,
  ensureAgentChat,
  ensureAgentActivity,
  markSparkBinDirty,
  mergeActivityBinsFromDb,
  startSqliteFlush,
  stopSqliteFlush,
  pushChatMessage,
  notifyAgentReplyFinal,
  feedStreamMessage,
  finishStreamMessage,
  cancelStreamText,
  clearLiveActivity,
  SPARK_BIN_MS,
  SPARK_BIN_COUNT,
} from '$lib/state/chat/chat.svelte';
import { activityVerb } from '$lib/chat/blocks';
import {
  hostsState,
  getActiveHost,
  updateHost,
  saveLastActiveHost,
  fetchHostToken,
  getOrgAssignedHost,
  revalidateChannel,
} from '$lib/state/features/hosts.svelte';
import { userState } from '$lib/state/features/user.svelte';
import { page } from '$app/state';
import type { RoleSimulationState } from '$lib/role-simulation';
const roleSimulation = () => (page.data as { roleSimulation?: RoleSimulationState }).roleSimulation;
import type { Host } from '$lib/types/host';
import {
  armEagerReconnect,
  clearPendingEagerReconnect,
  disarmEagerReconnect,
  isEagerReconnectArmed,
  scheduleEagerReconnect,
} from './gateway/eager-reconnect';
import { ConnectionLifecycleFence, isDistinctCutoverTarget } from './gateway/connection-lifecycle';
import { AuthenticatedSession } from './gateway/authenticated-session';
import { startSessionBootstrap } from './gateway/session-bootstrap';
import {
  publishGatewaySessionOwner,
  retireGatewaySessionOwner,
  type GatewaySessionOwner,
} from './gateway/session-owner.svelte';
import { autoSave, resetWorkshop } from '$lib/state/workshop/workshop.svelte';
import { ui } from '$lib/state/ui/ui.svelte';
import { toastError, toastInfo, toastSuccess, toastWarning } from '$lib/state/ui/toast.svelte';
import { pushReliabilityEvent, resetReliability } from '$lib/state/reliability/reliability.svelte';
// Restart machine only — the config EDITOR module ($lib/state/config/config.svelte)
// must never be imported statically here: it chains config-schema + the full
// paraglide messages chunk into the eager shell bundle.
import {
  restartState,
  onRestartReconnected,
  resetRestartState,
  beginRestart,
} from '$lib/state/config/restart.svelte';
import {
  updateState,
  applyUpdateStatus,
  bumpUpdateProgress,
  setUpdateProgress,
  isUpdateRestartExpected,
  type PendingUpdate,
  type UpdateApplyResult,
  type UpdateProgress,
} from '$lib/state/gateway/update-state.svelte';
import { extractText } from '$lib/utils/text';
import { runAssistantUiCalls } from '$lib/assistant/dispatch';
import { extractUiCalls } from '$lib/assistant/runner';
import { beginEffectRun } from '$lib/assistant/interrupted-effects';
import type { ChatMessage } from '$lib/types/chat';
import { loadAgentGroups } from '$lib/state/features/agent-groups.svelte';
// Lazy paraglide messages: this module loads with the root layout, and a
// module-scope `import * as m` drags the full both-locale messages chunk
// (~495KB) into the eager shell bundle. The only consumers are rare
// update-flow toasts, so they fetch the chunk on demand.
const msgs = () => import('$lib/paraglide/messages');
import {
  GatewayClient,
  newTraceparent,
  uuid,
  parseAgentSessionKey,
  type HelloOk,
  type ChatEvent,
  type Session,
  type EventFrame,
} from '@minion-stack/shared';
// Internal: event handlers below call loadChatHistory on stream errors. The
// function now lives in the chat-rpc sub-module — function-only cycle, ESM-safe.
import { loadChatHistory } from './gateway/chat-rpc';
// RPC primitives (client + sendRequest/sendInstall) live in the leaf
// `gateway-rpc` module so config/reliability/chat-rpc can import them without
// forming a static import cycle back through this file. We re-export them below
// to preserve the `$lib/services/gateway.svelte` import paths consumers use.
import {
  getClient,
  setClient,
  setChannelStatusSink,
  setReconnectSink,
  sendRequest,
  sendInstall,
  refreshChannelStatus,
  gwTrace,
} from './gateway-rpc';
import { env as publicEnv } from '$env/dynamic/public';
import { browserSharedTokenOff } from '$lib/gateway-browser-token';
import { gatewayMethodAllowed, refuseForRole } from './gateway/platform-admin-methods';

/** The captured transport, with the same "your role can't" gate as `sendRequest` (spec 045). */
function guardedRequest(client: GatewayClient) {
  return (method: string, params?: unknown) =>
    gatewayMethodAllowed(method) ? client.request(method, params) : refuseForRole();
}

setChannelStatusSink((status) => {
  gw.channels = status as typeof gw.channels;
});

// ─── Pi-Agent Notification Preferences ────────────────────────────────────────

type NotificationPrefs = {
  orchestrationStarted: boolean;
  orchestrationCompleted: boolean;
  subagentFailed: boolean;
  showOn: 'homepage' | 'all' | 'never';
};

const DEFAULT_PREFS: NotificationPrefs = {
  orchestrationStarted: true,
  orchestrationCompleted: true,
  subagentFailed: true,
  showOn: 'all',
};

function getNotificationPrefs(): NotificationPrefs {
  try {
    const raw =
      typeof localStorage !== 'undefined' ? localStorage.getItem('minion-hub:notifications') : null;
    if (raw) return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
  } catch {
    /* ignore */
  }
  return DEFAULT_PREFS;
}

function shouldShowToast(prefs: NotificationPrefs): boolean {
  if (prefs.showOn === 'never') return false;
  if (prefs.showOn === 'all') return true;
  // 'homepage' — only show on root route
  if (typeof window !== 'undefined') return window.location.pathname === '/';
  return false;
}

/** Map gateway's GatewaySessionRow (key field) to hub's Session (sessionKey field). */
function mapGatewaySessionRows(raw: unknown[]): Session[] {
  return raw
    .filter((r): r is Record<string, unknown> => r != null && typeof r === 'object')
    .map((r) => {
      const key = String(r.key ?? '');
      const parsed = parseAgentSessionKey(key);
      return {
        sessionKey: key,
        agentId: parsed?.agentId,
        kind: r.kind as Session['kind'],
        label: r.label as string | undefined,
        displayName: r.displayName as string | undefined,
        channel: r.channel as string | undefined,
        model: r.model as string | undefined,
        updatedAt: r.updatedAt as number | undefined,
      };
    })
    .filter((s) => s.sessionKey);
}

// Internal state — plain vars, not $state.
// The GatewayClient instance lives in the `gateway-rpc` leaf (accessed via
// getClient()/setClient()) so RPC consumers can import `sendRequest` without a
// cycle. This file still owns the client *lifecycle*.
let stopSessionBootstrap: (() => void) | null = null;
const authenticatedSessions = new WeakMap<GatewayClient, AuthenticatedSession<HelloOk>>();
const identityKey = () =>
  JSON.stringify([
    userState.user?.id ?? null,
    userState.orgId,
    roleSimulation()?.generation ?? null,
    roleSimulation()?.active ?? false,
  ]);
let publishedOwner: { hostId: string; url: string; identity: string } | null = null;
// One-shot guard: when the gateway closes with NOT_PAIRED / "device identity
// required", we refetch the token and try exactly once more. A second auth-
// fatal close halts the reconnect loop and surfaces a CTA instead of letting
// the shared client autoReconnect with the same stale credential forever.
let notPairedRefetchAttempted = false;
// Fences overlapping lifecycle operations while they await token fetches or a
// backup handshake. Client identity fences socket callbacks; this generation
// additionally prevents an older async wsConnect/cutover from installing
// itself after a newer user action or reconnect attempt has won.
const lifecycleFence = new ConnectionLifecycleFence();

// ─── Gateway JWT (multi-tenant org identity) ────────────────────────────────
// When PUBLIC_GATEWAY_JWT_AUTH is enabled the dashboard additionally presents a
// hub-issued JWT (orgId/agentIds claims) on connect, so the gateway can org-scope
// the agent roster server-side. The shared-secret token still rides along as the
// operator credential — the JWT only adds identity. Self-healing: if the gateway
// ever rejects the JWT, disable it for the rest of the session and fall back to
// shared-token auth so the dashboard can never be locked out by a JWT problem.
// (Harmless when the gateway has no oidcIssuers configured — it ignores the jwt.)
let jwtAuthDisabled = false;
// A JWT rejection is usually transient (JWKS rotation/cache lag, clock skew) now
// that oidcIssuers IS configured. Permanently disabling the JWT would strand the
// whole session on UNSCOPED shared-token auth, where channel/account scoping
// fails open and other orgs' accounts leak in. So we re-enable the JWT after this
// cooldown and reconnect — bounding the cross-org fail-open window to the cooldown
// rather than "until page reload".
const JWT_RETRY_COOLDOWN_MS = 60_000;
let jwtRetryTimer: ReturnType<typeof setTimeout> | null = null;

function isJwtAuthEnabled(): boolean {
  return publicEnv.PUBLIC_GATEWAY_JWT_AUTH === 'true' && !jwtAuthDisabled;
}

// ─── Per-gateway JWT (spec 045 A3) ──────────────────────────────────────────
// Once `browserSharedTokenOff()`, the hub-issued JWT is the dashboard's only gateway
// credential: bound to one gateway (`aud=gw:<host>`), 900 s long, renewed on the
// socket every 600 s, and never swapped for the shared token.
/** A prefetched JWT older than this is re-minted, never presented (it lives 900 s). */
const JWT_PREFETCH_MAX_AGE_MS = 5 * 60_000;
const JWT_REFRESH_INTERVAL_MS = 600_000;

/**
 * The hub-issued gateway JWT, or the HTTP status that refused it (0 = network or
 * malformed body). `gatewayId` binds it to that gateway; without it the JWT
 * carries the legacy audience the token socket uses.
 */
async function requestGatewayJwt(gatewayId: string | null): Promise<string | number> {
  try {
    const url = gatewayId
      ? `/api/gateway/jwt?gatewayId=${encodeURIComponent(gatewayId)}`
      : '/api/gateway/jwt';
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) return res.status;
    const data = (await res.json()) as { token?: unknown };
    return typeof data.token === 'string' ? data.token : 0;
  } catch {
    return 0;
  }
}

/** Best-effort fetch of the audience-less JWT the token socket carries. Null on any failure. */
async function fetchGatewayJwt(): Promise<string | null> {
  const jwt = await requestGatewayJwt(null);
  return typeof jwt === 'string' ? jwt : null;
}

// One-shot JWT prefetch: wsConnect kicks this off so the fetch overlaps the
// token fetch + WS open + challenge instead of adding a serial RTT inside the
// handshake. Consume-once — auto-reconnect handshakes fetch fresh. Keyed by
// gateway id so a JWT minted for one gateway is never presented to another.
let prefetchedJwt: { gatewayId: string; at: number; jwt: Promise<string | number> } | null = null;
function prefetchGatewayJwt(gatewayId: string): void {
  if (browserSharedTokenOff()) {
    prefetchedJwt = { gatewayId, at: Date.now(), jwt: requestGatewayJwt(gatewayId) };
  } else if (isJwtAuthEnabled()) {
    prefetchedJwt = { gatewayId, at: Date.now(), jwt: fetchGatewayJwt().then((t) => t ?? 0) };
  }
}
function takePrefetchedJwt(gatewayId: string): Promise<string | number> | null {
  const p = prefetchedJwt;
  prefetchedJwt = null;
  return p && p.gatewayId === gatewayId && Date.now() - p.at < JWT_PREFETCH_MAX_AGE_MS
    ? p.jwt
    : null;
}

/** Issuance refused this viewer's role for the gateway: say so and stop, never retry (spec 045 I5). */
async function refuseGatewayRole(): Promise<void> {
  conn.connecting = false;
  conn.particleHue = 'red';
  setConnectError('gateway_forbidden');
  const m = await msgs();
  toastError(m.gateway_roleCantConnect(), undefined, { id: 'gateway-role-forbidden' });
}

/** A 1008 close whose reason implicates JWT validation (issuer/audience/exp/sig). */
function isJwtAuthClose(code: number, reason: string): boolean {
  return code === 1008 && /jwt/i.test(reason);
}

function isAuthFatalClose(code: number, reason: string): boolean {
  if (code !== 1008) return false;
  return /device identity required|pairing required|not paired/i.test(reason);
}

async function handleAuthFatalClose(reason: string): Promise<void> {
  const hostId = hostsState.activeHostId;
  if (!hostId) return;

  // Tear down the dead client so its autoReconnect timer is cancelled
  // (GatewayClient.close() sets `closed = true`, which short-circuits
  // scheduleReconnect on the way back up the close handler).
  const c = getClient();
  if (c) {
    setClient(null);
    authenticatedSessions.get(c)?.closed();
    c.close();
  }

  if (notPairedRefetchAttempted) {
    const info = describeGatewayError(reason);
    setConnectError(reason);
    toastError(info.title, info.hint, {
      id: 'gateway-not-paired',
      duration: Infinity,
    });
    return;
  }

  notPairedRefetchAttempted = true;
  toastInfo('Refetching gateway token…', 'One retry before giving up', {
    id: 'gateway-token-refetch',
  });
  await wsConnect();
}

// ─── Public API ───────────────────────────────────────────────────────────────

const OPERATOR_ROLE = 'operator';
const OPERATOR_SCOPES = [
  'operator.admin',
  'operator.read',
  'operator.write',
  'operator.approvals',
  'operator.pairing',
];

/**
 * Build a GatewayClient wired with the dashboard's auth/event/close handling.
 * Shared by `wsConnect` (the main client) and `cutoverToHost` (the
 * make-before-break backup client) — see specs/2026-07-11-ws-failover-eager-reconnect.md §3.2.
 *
 * Fencing: onEvent/onClose close over `client` (the instance being built) and
 * bail out if `getClient() !== client`. This makes a stray close/event from a
 * client that's no longer current (replaced by a cutover, or an eager
 * recreate) a complete no-op — it can never clobber `conn` state or spawn a
 * duplicate reconnect loop. Safe because these callbacks are only ever
 * invoked asynchronously, after the `const client = new GatewayClient(...)`
 * assignment has completed.
 */
/**
 * Diagnostic breadcrumbs (2026-09-08): the owner's iPhone stays "connecting"
 * after the gateway ACCEPTS its connect frame — WebKit-only, not reproducible
 * on Chromium. Every lifecycle step logs to the console (session replay
 * captures console lines) and failures reach PostHog with the phase, since
 * Safari's window.onerror only yields an opaque "Script error." for them.
 * TODO(handoff): remove once the phone failure is root-caused.
 */
// gwTrace itself now lives in the `gateway-rpc` leaf module (see import above)
// so chat-rpc.ts can call it too without a static import cycle back through
// this file.
function gwFail(phase: string, err: unknown, detail?: Record<string, unknown>): void {
  console.error('[gateway:diag] FAIL', phase, err, detail ?? '');
  try {
    const ph = (
      window as Window & { posthog?: { captureException?: (e: Error, p?: object) => void } }
    ).posthog;
    ph?.captureException?.(err instanceof Error ? err : new Error(String(err)), {
      gateway_phase: phase,
      ...detail,
    });
  } catch {
    /* diagnostics never throw */
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('error', (ev) =>
    gwTrace('window.error', {
      message: ev.message,
      source: `${ev.filename}:${ev.lineno}:${ev.colno}`,
      stack: (ev.error as Error | undefined)?.stack,
    }),
  );
  window.addEventListener('unhandledrejection', (ev) =>
    gwTrace('window.unhandledrejection', {
      reason: String(ev.reason),
      stack: (ev.reason as Error | undefined)?.stack,
    }),
  );
}

function buildGatewayClient(host: Host, token: string): GatewayClient {
  const identity = identityKey();
  const owns = () =>
    getClient() === client &&
    hostsState.activeHostId === host.id &&
    getActiveHost()?.url === host.url &&
    identityKey() === identity;
  let readOwner: GatewaySessionOwner | undefined;
  // One renewal timer per live JWT-only socket (spec 045 I3). A failed renewal
  // is ignored: the gateway's 4401 close at expiry drives a normal reconnect,
  // whose challenge mints a fresh JWT.
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  const stopRefresh = () => {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
  };
  const session = new AuthenticatedSession<HelloOk>(owns, (hello, current) => {
    readOwner = publishAuthenticatedSession(client, host, hello, current);
    stopRefresh();
    // Token sockets are never renewed: a pre-A1 gateway broadcasts auth.refresh to every socket.
    if (!browserSharedTokenOff()) return;
    refreshTimer = setInterval(async () => {
      if (!current()) return stopRefresh();
      const jwt = await requestGatewayJwt(host.id);
      if (typeof jwt !== 'string' || !current()) return;
      await client.request('auth.refresh', { jwt }).catch(() => {});
    }, JWT_REFRESH_INTERVAL_MS);
  });
  const client: GatewayClient = new GatewayClient({
    url: host.url,
    autoReconnect: true,

    onAuthenticated(hello) {
      session.authenticated(hello as HelloOk);
    },

    onOpen() {
      if (!owns()) return;
      // Wire the binary (Yjs workshop sync) listener onto the freshly-opened
      // socket. This fires on EVERY (re)connect — GatewayClient.scheduleReconnect
      // calls connect() internally, which creates a new socket and re-fires
      // onOpen. Wiring here (rather than only in the one-shot `.connect().then`)
      // is what keeps binary sync alive across auto-reconnects. For a backup
      // client (cutover) built before it's registered as current, this is a
      // harmless no-op — rawSocket() still resolves the OLD client via
      // getClient() until the atomic swap runs, so nothing gets mis-wired.
      gwTrace('socket.open', { url: host.url, ua: navigator.userAgent });
      try {
        wireBinaryListener();
      } catch (e) {
        gwFail('wireBinaryListener', e);
      }
    },

    async onChallenge(_nonce: string): Promise<Record<string, unknown>> {
      gwTrace('challenge.received');
      // Control-UI auth model: the shared-secret gateway token (carried in WS
      // upgrade headers + the connect frame's auth path) IS the credential.
      // The real access filter is the hub's user_servers link — only users
      // approved for this host can even fetch the token via POST /api/servers/[id]/token.
      //
      // We DELIBERATELY do not send a `device` field. Sending it would force
      // the gateway into its per-device-pairing branch (message-handler.ts:705),
      // requiring an out-of-band `minion devices approve` for every new hub
      // instance — wrong UX for control-UI clients. The gateway's no-device
      // branch already accepts valid shared-secret auth (canSkipDevice =
      // sharedAuthOk) and that's the correct path for the UI.

      // Carry the Better Auth user id forward so the gateway can scope
      // per-user RPCs (myAgent.feedToday, etc.) to the right tenant. The
      // gateway accepts this claim only when the connection also presents
      // a valid shared-secret token + operator scope — same trust boundary
      // as the secret itself. See `message-handler.ts` proxy-userId block.
      const userId = userState.user?.id;

      // Best-effort org-identity JWT (gated). Only included when fetched OK; a
      // failed fetch falls back to shared-token auth (orgId undefined => full
      // roster) rather than sending a known-bad credential.
      let jwt: string | null = null;
      if (browserSharedTokenOff()) {
        // The JWT is the whole credential: a reconnect without one must fail, never fall back.
        const minted = await (takePrefetchedJwt(host.id) ?? requestGatewayJwt(host.id));
        if (identityKey() !== identity)
          throw new Error('Gateway identity changed during authentication');
        if (minted === 403) {
          if (getClient() === client) {
            setClient(null);
            session.closed();
            client.close();
            void refuseGatewayRole();
          }
          throw new Error('gateway_forbidden');
        }
        // Outage: the failed handshake closes the socket and autoReconnect backs off.
        if (typeof minted !== 'string') throw new Error('could not load gateway token');
        jwt = minted;
      } else {
        try {
          const legacy = isJwtAuthEnabled()
            ? await (takePrefetchedJwt(host.id) ?? fetchGatewayJwt())
            : null;
          jwt = typeof legacy === 'string' ? legacy : null;
        } catch (e) {
          gwFail('challenge.jwt', e);
        }
      }
      if (identityKey() !== identity)
        throw new Error('Gateway identity changed during authentication');
      gwTrace('challenge.replying', { hasJwt: !!jwt, hasToken: !!token, userId: userId ?? null });

      return {
        minProtocol: 3,
        maxProtocol: 3,
        // `displayName` is the human user's name (not the UI's) — the gateway
        // surfaces it as SenderName so a personal agent greets the user by name
        // instead of asking what to call them during onboarding.
        client: {
          id: 'minion-control-ui',
          version: '1.0',
          platform: 'web',
          mode: 'ui',
          displayName: userState.user?.displayName ?? undefined,
        },
        role: OPERATOR_ROLE,
        scopes: OPERATOR_SCOPES,
        // `tool-events` opts this connection into live per-run tool events
        // (stream:'tool' agent frames) — drives the real-time activity verbs
        // and live tool rows in chat surfaces.
        caps: ['tool-events'],
        auth: token ? { token } : undefined,
        jwt: jwt ?? undefined,
        userId,
        userAgent: navigator.userAgent,
        locale: navigator.language,
      };
    },

    onEvent(frame: EventFrame) {
      // Fence: a client that's been replaced (cutover, or an eager recreate)
      // must never mutate shared event-sequence/handler state.
      if (!session.capture()()) return;
      // `seq` is a broadcaster-global counter stamped BEFORE the gateway's
      // per-client scope filter, so a skipped seq means "not for us", not
      // "dropped". Track it for debugging; never warn on gaps.
      if (typeof frame.seq === 'number') gw.lastSeq = frame.seq;
      try {
        handleEvent(frame as unknown as Record<string, unknown>, readOwner);
      } catch (e) {
        gwFail('event', e, { event: String(frame.event) });
      }
    },

    onClose(code: number, reason: string) {
      stopRefresh();
      session.closed();
      if (readOwner) retireGatewaySessionOwner(readOwner);
      // Fence: ignore entirely if this client is no longer the current one —
      // it was replaced by a cutover (H2) or an eager recreate (H1). Without
      // this a stale close could flip `conn.connected` back to false right
      // after a successful cutover, or spawn a duplicate reconnect loop.
      if (!owns()) return;
      stopPolling();
      resetReliability();
      gwTrace('socket.close', { code, reason });

      conn.connected = false;
      conn.connecting = false;
      const expectedRestart = code === 1012 || isEagerReconnectArmed();
      conn.particleHue = expectedRestart ? 'amber' : 'red';
      // Update install in flight (progress set, pending not yet confirmed
      // landed): the gateway dropping the WS *is* the restart step.
      if (updateState.pending && updateState.progress && updateState.progress.pct < 90) {
        bumpUpdateProgress({ phase: 'restarting', pct: 90 });
      }
      // The underlying socket is gone; detach the binary listener bound to it so
      // it doesn't leak or fire against a dead socket. onOpen re-wires the next
      // socket on reconnect.
      teardownBinaryWiring();

      // 1012 Service Restart: the gateway's authoritative "this is a
      // deliberate restart, come right back" signal (RFC 6455 registry).
      // Arm the eager reconnect window and, when no update flow is already
      // narrating the restart (isUpdateRestartExpected() covers that case
      // via the bump above), fall back to the config-restart amber path so a
      // manual gateway restart still ambers instead of reading as an outage.
      if (code === 1012) {
        armEagerReconnect();
        if (!isUpdateRestartExpected()) beginRestart();
      }

      // JWT rejected by the gateway (e.g. oidcIssuers not yet configured, or an
      // expired/invalid token): disable the JWT for the rest of the session and
      // reconnect on shared-token auth alone. Self-healing — the dashboard is
      // never locked out by a JWT problem; it just loses org-scoping.
      // Never once the JWT is the only credential: there is nothing to fall back to (spec 045 I5).
      if (!browserSharedTokenOff() && isJwtAuthEnabled() && isJwtAuthClose(code, reason)) {
        jwtAuthDisabled = true;
        console.warn(
          '[hub] gateway rejected JWT — temporarily falling back to shared-token auth:',
          reason,
        );
        // Re-enable the JWT after a cooldown and reconnect, so a transient
        // rejection doesn't leave the session permanently unscoped (cross-org
        // fail-open). If the next attempt fails too, this same path re-arms.
        if (jwtRetryTimer) clearTimeout(jwtRetryTimer);
        jwtRetryTimer = setTimeout(() => {
          jwtRetryTimer = null;
          jwtAuthDisabled = false;
          if (identityKey() !== identity || hostsState.activeHostId !== host.id) return;
          const live = getClient();
          if (live) {
            setClient(null);
            authenticatedSessions.get(live)?.closed();
            live.close();
          }
          void wsConnect();
        }, JWT_RETRY_COOLDOWN_MS);
        setClient(null);
        client.close();
        void wsConnect();
        return;
      }

      // Auth-fatal closes (NOT_PAIRED / "device identity required") will never
      // recover by retrying the same token, so handle them out-of-band: one
      // forced token refetch + reconnect, then halt the reconnect loop and
      // surface a clear CTA. Without this, GatewayClient autoReconnect would
      // ping-pong against the same stale credential indefinitely.
      if (isAuthFatalClose(code, reason)) {
        void handleAuthFatalClose(reason);
        return;
      }

      // Eager reconnect (H1): while armed, bypass the shared client's own
      // exponential backoff — tear this client down (close() cancels its
      // internal reconnect timer) and schedule exactly one flat-cadence
      // reconnect attempt instead of waiting out backoffMs.
      if (isEagerReconnectArmed()) {
        setClient(null);
        client.close();
        scheduleEagerReconnect(() => void wsConnect());
      }
    },

    onReconnectScheduled(_delayMs: number) {
      // Reconnect scheduled — conn state already updated in onClose
    },
  });

  // Group every gateway RPC from this browser session under one trace id, so the
  // gateway's per-request SERVER spans (added in request-trace.ts) all share a
  // trace and read as one session in any OTLP backend. No browser OTel SDK
  // needed — the shared client stamps each frame's traceparent as a child of
  // this root. (newTraceparent() with no parent mints a fresh root.)
  client.setParentTraceparent(newTraceparent());
  authenticatedSessions.set(client, session);

  return client;
}

function publishAuthenticatedSession(
  client: GatewayClient,
  host: Host,
  hello: HelloOk,
  current: () => boolean,
): GatewaySessionOwner | undefined {
  if (!current()) return;
  stopPolling();
  resetReliability();
  const owner = publishGatewaySessionOwner({
    actorId: userState.user?.id ?? '',
    orgId: userState.orgId ?? '',
    hostId: host.id,
    hostUrl: host.url,
    methods: Array.isArray(hello.features?.methods) ? hello.features.methods : null,
    current,
    request: guardedRequest(client),
  });
  publishedOwner = { hostId: host.id, url: host.url, identity: identityKey() };
  gwTrace('hello.received', { protocol: hello.protocol });
  const wasReconnect = conn.backoffMs > 800;
  conn.backoffMs = 800;
  conn.connected = true;
  conn.connecting = false;
  conn.closed = false;
  conn.particleHue = 'blue';
  conn.connectedAt = Date.now();
  clearConnectError();
  disarmEagerReconnect();
  notPairedRefetchAttempted = false;
  if (wasReconnect) toastSuccess('Reconnected', host.name ?? host.url);
  gw.hello = hello;
  gw.presence = hello.snapshot?.presence ?? [];
  const entry = hostsState.hosts.find((candidate) => candidate.id === host.id);
  if (entry) {
    entry.lastConnectedAt = conn.connectedAt;
    void updateHost(
      host.id,
      { name: entry.name, url: entry.url, lastConnectedAt: conn.connectedAt },
      { silent: true },
    ).catch(() => {
      // A failed background stamp must not turn a healthy socket into an
      // unhandled rejection. Foreground updateHost callers still see errors.
      console.debug('[gateway] Could not persist last-connected timestamp');
    });
    saveLastActiveHost(host.id);
  }
  onHelloOk(hello, client, current);
  void resolveServerId(host, current);
  return owner;
}

// A `chat.send` ack that never came means the socket is dead, not the turn:
// chat-rpc asks for a reconnect through the leaf module instead of waiting
// ~60 s for the gateway's ping heartbeat to terminate the socket.
// Inside the eager window so a token fetch or connect that fails while the
// network is still down keeps retrying on the flat cadence instead of ending
// in a red toast with no retry.
setReconnectSink(() => {
  armEagerReconnect();
  void wsConnect();
});

export async function wsConnect() {
  if (roleSimulation()?.active) {
    wsDisconnect({ persistWorkshop: false });
    return;
  }
  const generation = lifecycleFence.begin();
  const identity = identityKey();
  const activeHost = getActiveHost();
  const host = activeHost ? { ...activeHost } : null;
  if (!host?.url) {
    wsDisconnect();
    return;
  }
  conn.connected = false;
  conn.closed = false;
  conn.connecting = true;
  conn.particleHue = 'amber';

  gw.lastSeq = null;
  // A fresh manual/programmatic connect supersedes any eager-reconnect
  // attempt already in flight from a previous close (H1 stacking guard).
  clearPendingEagerReconnect();

  stopPolling();
  retireGatewaySessionOwner();
  resetReliability();
  if (
    publishedOwner &&
    (publishedOwner.hostId !== host.id ||
      publishedOwner.url !== host.url ||
      publishedOwner.identity !== identity)
  ) {
    resetGatewayData(publishedOwner.hostId);
    publishedOwner = null;
  }
  // Retire ownership before close: even synchronous close callbacks are stale.
  const existing = getClient();
  if (existing) {
    setClient(null);
    authenticatedSessions.get(existing)?.closed();
    existing.close();
  }
  teardownBinaryWiring();

  const capturedHostId = hostsState.activeHostId;

  // Fetch the gateway token fresh from the server. The token is NEVER read
  // from localStorage — that's the whole point of this design. If the user
  // isn't authenticated to the hub (401) or the server can't be reached,
  // surface the failure immediately instead of attempting a handshake with
  // a stale/missing token (which fails as a confusing NOT_PAIRED close).
  if (!capturedHostId) {
    conn.connecting = false;
    return;
  }
  prefetchGatewayJwt(capturedHostId);
  let minted: string | number | null = null;
  let fetched: string | null;
  if (browserSharedTokenOff() && prefetchedJwt) {
    // No shared token: mint this gateway's JWT before opening the socket, so a
    // refused role stops here. The challenge presents it. An issuance outage is
    // not final: the challenge re-mints, and a failed handshake gets the existing
    // "unreachable" toast and the client's own backoff (spec 045 A3 audit F5).
    minted = await prefetchedJwt.jwt;
    if (typeof minted !== 'string') prefetchedJwt = null;
    fetched = '';
  } else {
    fetched = await fetchHostToken(capturedHostId);
  }
  if (
    !lifecycleFence.isCurrent(generation) ||
    identityKey() !== identity ||
    hostsState.activeHostId !== capturedHostId ||
    getActiveHost()?.url !== host.url
  )
    return;
  if (minted === 403) {
    await refuseGatewayRole();
    return;
  }
  if (fetched === null) {
    conn.connecting = false;
    if (isEagerReconnectArmed()) {
      conn.particleHue = 'amber';
      scheduleEagerReconnect(() => void wsConnect());
      return;
    }
    conn.particleHue = 'red';
    const info = describeGatewayError('could not load gateway token');
    setConnectError('could not load gateway token');
    toastError(info.title, info.hint, { id: 'gateway-token-unavailable' });
    return;
  }
  const token = fetched.trim();

  const newClient = buildGatewayClient(host, token);

  // Register the client in the leaf BEFORE connect() so onOpen (which fires the
  // moment the socket opens, and again on every auto-reconnect) sees it and can
  // wire the binary listener via getClient().
  setClient(newClient);

  void newClient.connect().catch((err) => {
    gwFail('connect', err);
    if (!lifecycleFence.isCurrent(generation) || getClient() !== newClient) return;
    if (isEagerReconnectArmed()) {
      conn.particleHue = 'amber';
      scheduleEagerReconnect(() => void wsConnect());
      return;
    }
    console.error('[hub] connect failed:', err);
    const raw = String((err as Error)?.message ?? err);
    const info = describeGatewayError(raw);
    setConnectError(raw);
    toastError(info.title, info.hint, { id: 'gateway-connect-failed' });
    // Spec §F2: probe on connect failure. Ask the server to re-verify the
    // lease holder with a REAL WS upgrade and flip if it's dead. Only retry
    // when the lease actually moved — a blind retry against the same dead
    // instance is the reconnect loop this is meant to end. State does NOT
    // follow the flip (§F7); `revalidateChannel` surfaces that.
    void revalidateChannel().then((next) => {
      if (!next || next.serverId === capturedHostId) return;
      if (!lifecycleFence.isCurrent(generation)) return;
      void wsConnect();
    });
  });
}

/**
 * Make-before-break cutover to `host` (H2): build a backup client, await its
 * hello, then atomically swap it in as the main client — active-host state,
 * binary wiring, and per-gateway data are all repointed at the new host —
 * before closing the old client last. `conn.connected` never goes false
 * during a successful cutover. On backup-connect failure the old client is
 * left completely untouched (today's behavior).
 */
export async function cutoverToHost(
  host: Host,
  sourceHostId = hostsState.activeHostId,
): Promise<boolean> {
  if (roleSimulation()?.active) {
    wsDisconnect({ persistWorkshop: false });
    return false;
  }
  host = { ...host };
  const sourceClient = getClient();
  const identity = identityKey();
  const generation = lifecycleFence.snapshot();
  // JWT-only: no token to fetch; the backup's challenge mints its own JWT for
  // `host` (a prefetch for another gateway is never presented).
  const fetched = browserSharedTokenOff() ? '' : await fetchHostToken(host.id);
  if (
    !lifecycleFence.isCurrent(generation) ||
    getClient() !== sourceClient ||
    identityKey() !== identity
  )
    return false;
  if (fetched === null) return false;
  const token = fetched.trim();

  const backup = buildGatewayClient(host, token);
  try {
    await backup.connect();
  } catch (err) {
    console.error('[hub] cutover to host failed:', err);
    backup.close();
    return false;
  }

  // The source may have dropped (and eager reconnect may have started) while
  // the backup handshake was in flight. Never let that now-stale cutover
  // overwrite the newer connection lifecycle.
  if (
    !lifecycleFence.isCurrent(generation) ||
    getClient() !== sourceClient ||
    !conn.connected ||
    identityKey() !== identity ||
    !authenticatedSessions.get(backup)?.ready
  ) {
    backup.close();
    return false;
  }

  // Atomic swap. The old client's onClose is fenced (getClient() !== old, see
  // buildGatewayClient) so closing it below is inert — it can't clobber any
  // of the state we're about to set from the new client's perspective.
  const old = getClient();
  lifecycleFence.invalidate();
  setClient(backup);
  if (hostsState.activeHostId !== host.id) hostsState.activeHostId = host.id;

  // Re-wire the binary listener now that getClient() resolves to `backup` —
  // its own onOpen fired while the old client was still current, so that
  // first wire attempt was a no-op (see buildGatewayClient's onOpen note).
  teardownBinaryWiring();
  wireBinaryListener();

  // Same per-gateway data reset a manual host switch does today.
  resetGatewayData(sourceHostId);

  if (old) authenticatedSessions.get(old)?.closed();
  authenticatedSessions.get(backup)!.activate();

  // Close the OLD client last — its onClose is fenced, so this can't undo
  // anything we just set.
  if (old) old.close();
  return true;
}

export function wsDisconnect(options: { persistWorkshop?: boolean } = {}) {
  lifecycleFence.invalidate();
  conn.closed = true;
  conn.connected = false;
  conn.connecting = false;

  conn.particleHue = 'red';

  const c = getClient();
  if (c) {
    setClient(null);
    authenticatedSessions.get(c)?.closed();
    c.close();
  }
  teardownBinaryWiring();

  if (jwtRetryTimer) {
    clearTimeout(jwtRetryTimer);
    jwtRetryTimer = null;
  }
  clearPendingEagerReconnect();

  resetGatewayData(
    publishedOwner?.hostId ?? hostsState.activeHostId,
    options.persistWorkshop !== false,
  );
  publishedOwner = null;

  ui.shutdownReason = null;
  clearConnectError();
  conn.backoffMs = 800;
}

/**
 * Per-gateway data reset shared by `wsDisconnect` (full teardown) and
 * `cutoverToHost` (H2 — data reset while the socket stays live on the new
 * client). `hostIdForAutosave` is the host being left, so the workshop
 * layout is saved under the right key before it's cleared.
 */
function resetGatewayData(hostIdForAutosave: string | null, persistWorkshop = true): void {
  retireGatewaySessionOwner();
  resetReliability();
  stopPolling();
  stopSqliteFlush();

  // Save current host's workshop layout before clearing state
  if (persistWorkshop) autoSave(hostIdForAutosave);
  resetWorkshop();

  // Clear session status timers and eviction timers
  for (const tid of Object.values(ui.sessionStatusTimers)) clearTimeout(tid);
  for (const tid of sessionEvictTimers.values()) clearTimeout(tid);
  sessionEvictTimers.clear();
  ui.sessionStatusTimers = {};
  ui.sessionStatus = {};
  ui.selectedAgentId = null;

  // Reset data
  gw.hello = null;
  gw.agents = [];
  gw.defaultAgentId = null;
  ui.selectedServerId = null;
  clearSessions();
  gw.presence = [];
  gw.health = null;
  gw.channels = null;
  gw.cronJobs = [];
  gw.lastSeq = null;

  // Reset chat/activity (shallow clear)
  for (const k of Object.keys(agentChat)) delete (agentChat as Record<string, unknown>)[k];
  for (const k of Object.keys(agentActivity)) delete (agentActivity as Record<string, unknown>)[k];
}

// `sendRequest` / `sendInstall` now live in the `gateway-rpc` leaf (to break the
// import cycle). Re-exported here so the many `$lib/services/gateway.svelte`
// consumers keep their existing import paths.
export { sendRequest, sendInstall };

// ─── Internal ─────────────────────────────────────────────────────────────────

function enterEagerRestartFallback(version?: string): void {
  armEagerReconnect();
  bumpUpdateProgress({ phase: 'migrating', pct: 3, version });
  beginRestart();
}

async function resolveServerId(host: Host, current: () => boolean) {
  try {
    const res = await fetch('/api/servers');
    if (!res.ok) return;
    const { servers } = await res.json();
    if (!current() || !Array.isArray(servers)) return;

    const hostUrl = host.url.replace(/\/+$/, '');
    const match = servers.find((s: { url?: string }) => {
      if (!s.url) return false;
      return s.url.replace(/\/+$/, '') === hostUrl;
    });
    if (match) {
      ui.selectedServerId = match.id;
      void fetchActivityBinsFromDb(match.id, current);
      startSqliteFlush(match.id);
      loadAgentGroups(match.id);
    }
  } catch {
    // non-critical — UI will work without server ID, just can't fetch missions
  }
}

async function fetchActivityBinsFromDb(serverId: string, current: () => boolean): Promise<void> {
  const since = Date.now() - 86_400_000; // 24h ago
  try {
    const res = await fetch(`/api/servers/${serverId}/activity-bins?since=${since}`);
    if (!res.ok) return;
    const { bins } = await res.json();
    if (current() && Array.isArray(bins)) mergeActivityBinsFromDb(bins);
  } catch {
    /* non-critical */
  }
}

function handleEvent(evt: Record<string, unknown>, owner?: GatewaySessionOwner) {
  switch (evt.event) {
    case 'agent':
      onAgentEvent(evt.payload as Record<string, unknown>);
      break;
    case 'chat':
      onChatEvent(evt.payload as ChatEvent);
      break;
    case 'presence':
      onPresenceEvent(evt.payload);
      break;
    case 'health':
      gw.health = evt.payload;
      break;
    case 'tick':
      ui.lastTickAt = Date.now();
      break;
    case 'shutdown': {
      const reason = (evt.payload as { reason?: string })?.reason ?? 'Gateway shutting down';
      ui.shutdownReason = reason;
      // Expected restart (update install / config save) — the progress bar and
      // calm banner already tell the story; a sticky red toast is just noise.
      if (!isUpdateRestartExpected() && restartState.phase !== 'restarting') {
        toastError('Gateway shutdown', reason, { id: 'gateway-shutdown', duration: Infinity });
      }
      break;
    }
    case 'cache.invalidate': {
      const { tags } = evt.payload as { tags: string[] };
      for (const tag of tags) {
        void queryClient.invalidateQueries({ queryKey: [tag] });
      }
      break;
    }
    case 'reliability':
      if (evt.payload && typeof evt.payload === 'object') {
        pushReliabilityEvent(evt.payload, owner);
      }
      break;
    case 'update.available': {
      updateState.pending = evt.payload as PendingUpdate;
      // A fresh pending update supersedes any leftover progress from the last install.
      setUpdateProgress(null);
      const pendingVersion = updateState.pending.version;
      void msgs().then((m) =>
        toastInfo(
          m.gateway_update_available_title(),
          m.gateway_update_available_body({ version: pendingVersion }),
          { id: 'gateway-update' },
        ),
      );
      break;
    }
    case 'update.progress': {
      const p = evt.payload as UpdateProgress;
      if (p && typeof p.pct === 'number') bumpUpdateProgress(p);
      // The gateway is about to restart — arm eager reconnect so the drop
      // (whenever it lands) gets a flat-cadence probe instead of exponential
      // backoff.
      if (p?.phase === 'restarting') armEagerReconnect();
      break;
    }
    case 'update.migrating': {
      // Fleet-update orchestrator (spec §3.4) telling connected sessions an
      // instance is about to drain — arrives BEFORE the WS drop, so we can
      // react calmly instead of surprising the user with a bare disconnect.
      const p = evt.payload as { version?: string; reason?: string } | undefined;
      const sourceHostId = hostsState.activeHostId;
      const sourceHost = getActiveHost();
      const assignedHost = getOrgAssignedHost();
      if (isDistinctCutoverTarget(sourceHost, assignedHost)) {
        // This session's org is assigned to a different candidate (stale
        // manual pick / admin browsing). Its successful hello
        // is the only available trustworthy health proof; lastConnectedAt is
        // historical and deliberately isn't treated as liveness.
        if (conn.connected) {
          // Arm before the parallel handshake so a source drop during cutover
          // still gets flat probes. A successful cutover disarms it.
          armEagerReconnect();
          void cutoverToHost(assignedHost, sourceHostId).then((ok) => {
            if (!ok && hostsState.activeHostId === sourceHostId) {
              enterEagerRestartFallback(p?.version);
            }
          });
        } else enterEagerRestartFallback(p?.version);
      } else {
        // The org genuinely lives on the draining instance — arm eager
        // reconnect (H1: the drain window can be up to ~60s, but the actual
        // drop/reconnect gap should be ~1s once it happens) and the same
        // "expected restart" flag the Updates card uses so the status dot
        // (ConnectionStatusIndicator) ambers before the drop, not after.
        enterEagerRestartFallback(p?.version);
      }
      break;
    }
    case 'update.applied': {
      const r = evt.payload as UpdateApplyResult;
      updateState.lastResult = r;
      updateState.installing = false;
      if (r.ok) {
        updateState.pending = null;
        bumpUpdateProgress({ phase: 'done', pct: 100, version: r.to });
      } else {
        setUpdateProgress(null);
        // A rolled-back update slower than the 30s restart window would
        // otherwise fail silently — this event is the authoritative failure
        // signal regardless of timing.
        void msgs().then((m) => toastError(m.gateway_update_installFailed(), r.detail));
      }
      break;
    }
    case 'channels.status':
      if (evt.payload && typeof evt.payload === 'object') {
        gw.channels = evt.payload as typeof gw.channels;
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('channels.status.updated'));
        }
      }
      break;
    case 'channels.status.changed':
      // Tenant sessions no longer receive the platform-wide `channels.status`
      // payload (GW-027); the gateway sends this payload-less signal instead and
      // the org-scoped RPC supplies the snapshot. Same downstream signal as the push.
      void refreshChannelStatus()
        .then((status) => {
          if (status && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('channels.status.updated'));
          }
        })
        .catch(() => {});
      break;
    case 'channels.whatsapp.qr': {
      const cid = (evt.payload as { channelId?: string })?.channelId;
      if (cid && !gw.pairingChannelIds.includes(cid)) {
        gw.pairingChannelIds = [...gw.pairingChannelIds, cid];
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('channels.whatsapp.qr', { detail: evt.payload }));
      }
      break;
    }
    case 'channels.whatsapp.paired':
    case 'channels.whatsapp.pairFailed': {
      const cid = (evt.payload as { channelId?: string })?.channelId;
      if (cid) gw.pairingChannelIds = gw.pairingChannelIds.filter((c) => c !== cid);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(evt.event as string, { detail: evt.payload }));
      }
      break;
    }
    case 'flows.run.event':
      // Live per-node Test Run feedback — flow-editor state listens on the window.
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('flows.run.event', { detail: evt.payload }));
      }
      break;
    case 'prompt.sections.preview.event':
      // Phase 3: progressive per-section reveal for the /agents Prompt tab.
      // Must be handled here explicitly — the generic `prompt.section.*`
      // default branch below collapses payloads into `prompt.sections.changed`,
      // which would drop the per-section breakdown this stream carries.
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('prompt.sections.preview.event', { detail: evt.payload }),
        );
      }
      break;
    case 'pi-agent.run-start':
    case 'pi-agent.run-end':
    case 'pi-agent.tool-call':
    case 'pi-agent.subagent-spawned':
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(evt.event as string, { detail: evt.payload }));
      }
      break;
    case 'pi-agent.subagent-completed': {
      const scPayload = evt.payload as
        { key?: string; status?: string; agentId?: string } | undefined;
      if (scPayload?.status === 'failed') {
        const prefs = getNotificationPrefs();
        if (prefs.subagentFailed && shouldShowToast(prefs)) {
          toastError('Subagent failed', scPayload?.key?.split(':').pop() ?? 'unknown');
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(evt.event as string, { detail: evt.payload }));
      }
      break;
    }
    case 'pi-agent.orchestration-progress': {
      const opPayload = evt.payload as
        { type?: string; orchestrationId?: string; data?: Record<string, unknown> } | undefined;
      const prefs = getNotificationPrefs();
      if (opPayload?.type === 'orchestration.started') {
        if (prefs.orchestrationStarted && shouldShowToast(prefs)) {
          toastInfo('Orchestration started', opPayload?.orchestrationId?.slice(0, 8) ?? '');
        }
      } else if (opPayload?.type === 'orchestration.completed') {
        const orchStatus = (opPayload?.data as { status?: string } | undefined)?.status;
        if (prefs.orchestrationCompleted && shouldShowToast(prefs)) {
          if (orchStatus === 'completed') {
            toastSuccess('Orchestration completed', opPayload?.orchestrationId?.slice(0, 8) ?? '');
          } else {
            toastError(
              'Orchestration ' + (orchStatus ?? 'ended'),
              opPayload?.orchestrationId?.slice(0, 8) ?? '',
            );
          }
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(evt.event as string, { detail: evt.payload }));
      }
      break;
    }
    default: {
      const evtName = evt.event as string | undefined;
      // Phase 25: bubble prompt.section.* mutations to a single window event
      // so /prompt subscribers can refetch usage without a per-event case.
      if (
        typeof evtName === 'string' &&
        evtName.startsWith('prompt.section.') &&
        typeof window !== 'undefined'
      ) {
        window.dispatchEvent(new CustomEvent('prompt.sections.changed', { detail: evt.payload }));
      }
      // Phase D-0c: debug.step.* (admin-only) — push to debug rune store
      if (typeof evtName === 'string' && evtName.startsWith('debug.step.')) {
        onDebugStepEvent(evtName, evt.payload);
      }
      break;
    }
  }
}

function onDebugStepEvent(eventName: string, payload: unknown) {
  if (!payload || typeof payload !== 'object') return;
  const stepFromName = eventName.slice('debug.step.'.length);
  // Special: debug.step.timeout — auto-resume notification, not a gate fire
  if (stepFromName === 'timeout') {
    const p = payload as { sessionKey?: unknown; step?: unknown; ts?: unknown };
    if (typeof p.sessionKey === 'string' && typeof p.step === 'string') {
      pushDebugStepTimeout({
        sessionKey: p.sessionKey,
        step: p.step as DebugStepName,
        ts: typeof p.ts === 'number' ? p.ts : Date.now(),
      });
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(eventName, { detail: payload }));
    }
    return;
  }
  // Step gate event: push into the debug store. Payload shape matches the
  // gateway's DebugStepEvent type.
  const p = payload as Partial<DebugStepEvent>;
  if (typeof p.sessionKey === 'string' && typeof p.step === 'string') {
    pushDebugStepEvent({
      category: 'debug.step',
      step: p.step as DebugStepName,
      sessionKey: p.sessionKey,
      agentId: typeof p.agentId === 'string' ? p.agentId : undefined,
      state: (p.state as Record<string, unknown>) ?? {},
      ts: typeof p.ts === 'number' ? p.ts : Date.now(),
    });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(eventName, { detail: payload }));
  }
}

function onAgentEvent(payload: Record<string, unknown>) {
  if (!payload) return;
  let agentId = payload.agentId as string | undefined;
  if (!agentId && payload.sessionKey)
    agentId = parseAgentId(payload.sessionKey as string) ?? undefined;
  if (!agentId) agentId = gw.defaultAgentId ?? 'default';

  const act = ensureAgentActivity(agentId);
  act.lastEventAt = Date.now();
  act.working = true;

  const now = Date.now();
  const binTs = Math.floor(now / SPARK_BIN_MS) * SPARK_BIN_MS;
  const binIdx = Math.floor(binTs / SPARK_BIN_MS) % SPARK_BIN_COUNT;
  act.sparkBins[binIdx] = (act.sparkBins[binIdx] ?? 0) + 1;
  markSparkBinDirty(agentId, binTs, act.sparkBins[binIdx]);

  if (act._workingTimer) clearTimeout(act._workingTimer);
  act._workingTimer = setTimeout(() => {
    act.working = false;
  }, 5000);

  // Live tool events (requires the `tool-events` connect cap): track per-run
  // tool calls + a context-aware activity verb for the main-session chat UIs.
  if (payload.stream === 'tool' && typeof payload.sessionKey === 'string') {
    const sk = payload.sessionKey;
    if (sk === `agent:${agentId}:main`) {
      const data = (payload.data ?? {}) as {
        phase?: string;
        name?: string;
        toolCallId?: string;
        args?: unknown;
        result?: unknown;
        isError?: boolean;
      };
      const name = typeof data.name === 'string' ? data.name : 'tool';
      const id = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      const chat = ensureAgentChat(agentId);
      if (id && data.phase === 'start') {
        if (!chat.liveTools.some((t) => t.id === id)) {
          chat.liveTools.push({ id, name, input: data.args, done: false });
          // Alias only the exact object ingested from this current run/session.
          const binding = getAcceptedRun(
            typeof payload.runId === 'string' ? payload.runId : undefined,
            sk,
          );
          if (binding && isRunCurrent(binding))
            associateRunMessage(chat.liveTools[chat.liveTools.length - 1], binding);
        }
        chat.liveActivity = activityVerb(name);
      } else if (id && (data.phase === 'result' || data.phase === 'end')) {
        // The gateway reports completion as `result` (pi-embedded handlers.tools);
        // `end` is kept for older gateways. Without this the live ring spun until commit.
        const t = chat.liveTools.find((x) => x.id === id);
        if (t) {
          t.done = true;
          t.isError = !!data.isError;
          if (data.result !== undefined) {
            t.result =
              typeof data.result === 'string' ? data.result : JSON.stringify(data.result, null, 2);
          }
        }
        if (!chat.liveTools.some((x) => !x.done)) chat.liveActivity = null;
      }
    }
  }

  if (payload.sessionKey) {
    const sk = payload.sessionKey as string;
    upsertSession({ sessionKey: sk, agentId: agentId, lastActiveAt: Date.now() });
    // Don't downgrade 'thinking' to 'running' — thinking is more specific
    if (ui.sessionStatus[sk] !== 'thinking') {
      const isNew = !(sk in ui.sessionStatus);
      ui.sessionStatus[sk] = 'running';
      if (isNew) capSessionStatus();
      if (ui.sessionStatusTimers[sk]) clearTimeout(ui.sessionStatusTimers[sk]);
      ui.sessionStatusTimers[sk] = setTimeout(() => {
        if (ui.sessionStatus[sk] === 'running') setSessionIdle(sk);
        delete ui.sessionStatusTimers[sk];
      }, 30000);
    }
  }
}

function onChatEvent(payload: ChatEvent) {
  if (!payload?.sessionKey) return;
  const agentId = parseAgentId(payload.sessionKey);
  if (!agentId) return;

  const chat = ensureAgentChat(agentId);
  const sk = payload.sessionKey;
  upsertSession({ sessionKey: sk, agentId, lastActiveAt: Date.now() });
  // Breadcrumb: a reply was lost once in prod with no client-side exception
  // and the socket still open — this is the only trace a dropped/misrouted
  // `chat` event leaves behind. No message text, just enough to correlate.
  gwTrace('chat.event', { state: payload.state, runId: payload.runId, sessionKey: sk });

  // Terminal authority belongs to its exact run, even while another run is displayed.
  // Event delivery is already fenced by the authenticated gateway session above.
  if (payload.state === 'error' || payload.state === 'aborted') terminalRun(payload.runId, sk);

  // Cross-run: a different run finished
  if (payload.runId && chat.runId && payload.runId !== chat.runId) {
    if (payload.state === 'final' && (sk === `agent:${agentId}:main` || sk === chat.sessionKey)) {
      void loadChatHistory(agentId, sk).then(() => notifyAgentReplyFinal(agentId));
    }
    return;
  }

  // The run has started producing events — hand the "thinking" indicator off to
  // the streaming bubble (streamMessage/stream now drive it) so it doesn't flash.
  chat.sending = false;

  if (payload.state === 'delta') {
    // Each delta carries the FULL partial assistant message so far. Feed it to
    // the smoother: reasoning + tool blocks show immediately, the answer text is
    // revealed progressively (the gateway throttles deltas to ~coarse chunks, so
    // raw rendering "jumps"; the smoother types it out). `chat.stream` is kept as
    // a plain-text mirror for the voice-call engine.
    const m = payload.message;
    const text = extractText(m);
    if (typeof text === 'string') {
      const cur = chat.stream ?? '';
      if (!cur || text.length >= cur.length) chat.stream = text;
    }
    feedStreamMessage(agentId, m && typeof m === 'object' ? (m as ChatMessage) : null);
    const isNew = !(sk in ui.sessionStatus);
    ui.sessionStatus[sk] = 'thinking';
    if (isNew) capSessionStatus();
    if (ui.sessionStatusTimers[sk]) clearTimeout(ui.sessionStatusTimers[sk]);
    ui.sessionStatusTimers[sk] = setTimeout(() => {
      if (ui.sessionStatus[sk] === 'thinking') setSessionIdle(sk);
      delete ui.sessionStatusTimers[sk];
    }, 60000);
  } else if (payload.state === 'final') {
    const previous = getAcceptedRun(payload.runId, sk);
    if (previous && (previous.state === 'claimed' || previous.state === 'finished')) return;
    // Hand the final message to the smoother: it keeps revealing until the full
    // answer text is shown, THEN commits the message (so the streamed text and
    // the committed bubble never disagree — no jump, no blink). The history
    // reconcile + reply-notify run after the commit.
    const fm = payload.message as { role?: string; content?: unknown } | null;
    const finalMsg: ChatMessage =
      fm && fm.role === 'assistant' && (Array.isArray(fm.content) || typeof fm.content === 'string')
        ? (fm as ChatMessage)
        : {
            role: 'assistant',
            content: [{ type: 'text', text: chat.stream ?? '' }],
            timestamp: Date.now(),
          };
    const binding = claimRunFinal(payload.runId, sk);
    if (binding) {
      if (extractUiCalls(extractText(finalMsg) ?? '').length) beginEffectRun(binding);
      associateRunMessage(finalMsg, binding);
      // A pending run that outlived a dead socket just completed live: drop
      // the "reconnecting" status line its lost ack left behind.
      chat.lastError = null;
    }
    chat.stoppedWithoutAnswer = false;
    chat.runId = null;
    finishStreamMessage(agentId, finalMsg, (committed) => {
      if (binding) associateRunMessage(committed, binding);
      clearLiveActivity(agentId);
      // Reconcile from the gateway on the main session AND on whichever
      // session is actually on screen (the floating assistant uses a
      // per-conversation `agent:<id>:chat:<uuid>` key, not main) — otherwise
      // a reply that landed server-side can go unrendered if the live event
      // never reaches this client.
      if (sk === `agent:${agentId}:main` || sk === chat.sessionKey) {
        void loadChatHistory(agentId, sk).then(() => notifyAgentReplyFinal(agentId));
      } else {
        notifyAgentReplyFinal(agentId);
      }
      // Live reply only (never history): execute the UI tool calls the model
      // emitted, and hand the results back as a silent turn when it needs them.
      void runAssistantUiCalls(agentId, extractText(finalMsg) ?? '', sk, binding);
    });
    if (binding && chat.streamMessage) associateRunMessage(chat.streamMessage, binding);
    setSessionIdle(sk);
    if (ui.sessionStatusTimers[sk]) {
      clearTimeout(ui.sessionStatusTimers[sk]);
      delete ui.sessionStatusTimers[sk];
    }
  } else if (payload.state === 'aborted') {
    cancelStreamText(agentId);
    clearLiveActivity(agentId);
    const msg = payload.message as { role?: string; content?: unknown } | null;
    if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
      pushChatMessage(chat, msg as never);
    } else if (chat.stream?.trim()) {
      pushChatMessage(chat, {
        role: 'assistant',
        content: [{ type: 'text', text: chat.stream }],
        timestamp: Date.now(),
      } as never);
    } else if (sk === chat.sessionKey) {
      // Nothing to keep: say so, or a stopped run looks like a lost one.
      chat.stoppedWithoutAnswer = true;
    }
    chat.stream = null;
    chat.streamMessage = null;
    chat.runId = null;
    setSessionIdle(sk);
    if (ui.sessionStatusTimers[sk]) {
      clearTimeout(ui.sessionStatusTimers[sk]);
      delete ui.sessionStatusTimers[sk];
    }
  } else if (payload.state === 'error') {
    cancelStreamText(agentId);
    clearLiveActivity(agentId);
    chat.stream = null;
    chat.streamMessage = null;
    chat.runId = null;
    chat.lastError = payload.errorMessage ?? 'chat error';
    setSessionIdle(sk);
    if (ui.sessionStatusTimers[sk]) {
      clearTimeout(ui.sessionStatusTimers[sk]);
      delete ui.sessionStatusTimers[sk];
    }
  }
}

function onPresenceEvent(payload: unknown) {
  if (Array.isArray(payload)) {
    gw.presence = payload;
  } else if (payload) {
    const p = payload as { instanceId?: string };
    const idx = gw.presence.findIndex((x) => x.instanceId === p.instanceId);
    if (idx >= 0) {
      // De-thrash: skip the reassignment (and the reactive invalidation it
      // triggers) when this single-entry update is identical to what we hold.
      if (presenceEntriesEqual(gw.presence[idx], payload as never)) return;
      gw.presence[idx] = payload as never;
    } else {
      gw.presence.push(payload as never);
    }
  }
}

/** Shallow structural equality for presence entries (cheap last-write-wins guard). */
function presenceEntriesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  for (const k of ak) {
    if (ao[k] !== bo[k]) return false;
  }
  return true;
}

/** 10-minute eviction timers for idle session status entries. */
const sessionEvictTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Hard cap on live session-status entries. A churny roster (sessions that come
 * and go faster than the 10-minute idle eviction) could otherwise grow
 * `ui.sessionStatus` unbounded. When over cap, evict the oldest entries
 * (insertion order) and tear down their timers.
 */
const SESSION_STATUS_CAP = 1000;

function capSessionStatus(): void {
  const keys = Object.keys(ui.sessionStatus);
  if (keys.length <= SESSION_STATUS_CAP) return;
  const overflow = keys.length - SESSION_STATUS_CAP;
  for (let i = 0; i < overflow; i++) {
    const sk = keys[i];
    const evict = sessionEvictTimers.get(sk);
    if (evict) {
      clearTimeout(evict);
      sessionEvictTimers.delete(sk);
    }
    if (ui.sessionStatusTimers[sk]) {
      clearTimeout(ui.sessionStatusTimers[sk]);
      delete ui.sessionStatusTimers[sk];
    }
    delete ui.sessionStatus[sk];
  }
}

/**
 * Mark a session as idle and schedule eviction of its status entry after 10 minutes.
 * Cancels any existing eviction timer for this key (reset on re-activity).
 */
function setSessionIdle(sk: string) {
  ui.sessionStatus[sk] = 'idle';
  const existing = sessionEvictTimers.get(sk);
  if (existing) clearTimeout(existing);
  sessionEvictTimers.set(
    sk,
    setTimeout(
      () => {
        sessionEvictTimers.delete(sk);
        delete ui.sessionStatus[sk];
        delete ui.sessionStatusTimers[sk];
      },
      10 * 60 * 1000,
    ),
  );
}

function parseAgentId(sessionKey: string): string | null {
  if (!sessionKey) return gw.defaultAgentId;
  const m = sessionKey.match(/^agent:([^:]+):/);
  if (m) return m[1];
  return gw.defaultAgentId;
}

/**
 * Apply a fresh agents.list result to `gw`. Single source of truth for the
 * agent roster so EVERY path that replaces `gw.agents` (initial onHelloOk AND
 * the 30s poller) gets identical scaffolding: defaultAgentId resolution + a
 * chat store, activity store, and `main` session row per agent. Without this,
 * an agent first seen by the poller would have no chat/activity scaffold and
 * would render broken until the next full reconnect.
 *
 * Does NOT load chat history — that's a heavier initial-load concern owned by
 * onHelloOk (the poller must stay cheap).
 */
function applyAgentsList(agents: unknown[] | undefined, defaultId: string | undefined): void {
  gw.agents = (agents ?? []) as typeof gw.agents;
  // Prefer the gateway-declared default; else keep whatever we already had
  // (poller refresh shouldn't reset it); else fall back to the first agent
  // (initial connect).
  gw.defaultAgentId =
    defaultId ??
    gw.defaultAgentId ??
    (gw.agents.length > 0 ? (gw.agents[0] as { id: string }).id : null);
  for (const agent of gw.agents) {
    const a = agent as { id: string };
    ensureAgentChat(a.id);
    ensureAgentActivity(a.id);
    upsertSession({
      sessionKey: `agent:${a.id}:main`,
      agentId: a.id,
      label: 'main',
      status: 'idle',
    });
  }
}

/**
 * Post-reconnect update-outcome check via update.status. `current` there is
 * the full timestamped version (unlike hello.server.version, which can be a
 * bare channel tag like "dev"), so it's the only reliable success signal.
 */
async function confirmUpdateOutcomeViaStatus(
  targetVersion: string,
  current: () => boolean,
): Promise<void> {
  try {
    const res = await fetch('/api/gateway/update');
    if (!res.ok) return;
    const status = (await res.json()) as {
      current?: string | null;
      pending?: PendingUpdate | null;
      lastResult?: UpdateApplyResult | null;
    };
    if (!current()) return;
    applyUpdateStatus(status);
    if (status.current === targetVersion) {
      updateState.pending = null;
      setUpdateProgress({ phase: 'done', pct: 100, version: targetVersion });
      void msgs().then(
        (m) =>
          current() && toastSuccess(m.gateway_update_restartSuccess({ version: targetVersion })),
      );
    } else if (status.lastResult && !status.lastResult.ok) {
      // Rolled back — the 'update.applied' handler owns the failure toast;
      // just settle the bar.
      setUpdateProgress(null);
    } else if (status.pending?.version === targetVersion) {
      // Reconnected on the old version with the update still pending.
      setUpdateProgress(null);
      void msgs().then((m) => {
        if (current()) toastWarning(m.gateway_update_restartMismatch());
      });
    }
  } catch {
    /* leave state as-is — 'update.applied' or the card's refetch settles it */
  }
}

function onHelloOk(hello: HelloOk, client: GatewayClient, current: () => boolean) {
  // Update-install outcome check, on EVERY reconnect regardless of
  // restartState.phase — a real update (npm install + restart + boot)
  // routinely exceeds the 30s restart window, so by the time the gateway is
  // back the phase may already be 'failed' and `installing` already reset by
  // the timeout. The 'update.applied' WS event is the authoritative result,
  // but it can race the reconnect — the version comparison is a minimal
  // fallback so the user always gets a toast and the Install button never
  // sticks on "Installing…".
  let updateToastShown = false;
  const targetVersion = updateState.pending?.version;
  if (targetVersion && hello.server?.version === targetVersion) {
    // The pending update landed (also covers reconnects after the 30s window).
    updateState.installing = false;
    updateState.pending = null;
    setUpdateProgress({ phase: 'done', pct: 100, version: targetVersion });
    void msgs().then(
      (m) => current() && toastSuccess(m.gateway_update_restartSuccess({ version: targetVersion })),
    );
    updateToastShown = true;
  } else if (targetVersion && (updateState.installing || updateState.progress)) {
    // Install in flight but hello is inconclusive — prod gateways report a
    // bare channel tag ("dev") in hello.server.version that never equals the
    // full timestamped pending version. Confirm against update.status's
    // `current` before judging the outcome; it also owns the outcome toast,
    // so suppress the generic reconnect toast for this reconnect.
    updateState.installing = false;
    updateToastShown = true;
    void confirmUpdateOutcomeViaStatus(targetVersion, current);
  } else if (updateState.installing) {
    updateState.installing = false;
  }
  // If gateway was restarting after a config save, signal reconnection —
  // silent when the update toast already covered this reconnect (one toast).
  if (restartState.phase === 'restarting') {
    onRestartReconnected({ silent: updateToastShown });
  } else if (updateToastShown) {
    // A >30s update restart leaves phase 'failed' behind — clear it so the
    // settings page's auto-save-on-reconnect (which requires 'idle') works.
    resetRestartState();
  }

  stopSessionBootstrap = startSessionBootstrap({
    current,
    request: guardedRequest(client),
    fetcher: fetch,
    agents(value, initial) {
      const result = value as { agents?: never[]; defaultId?: string } | null;
      applyAgentsList(result?.agents, result?.defaultId);
      if (initial)
        for (const agent of gw.agents)
          void loadChatHistory((agent as { id: string }).id, undefined, current);
    },
    sessions(value) {
      mergeSessions(mapGatewaySessionRows((value as { sessions?: unknown[] })?.sessions ?? []));
    },
    health(value) {
      gw.health = value;
    },
    presence(value) {
      if (Array.isArray(value)) gw.presence = value;
    },
    channels(value) {
      if (value) gw.channels = value;
    },
    cron(value) {
      if (value) gw.cronJobs = (value as { jobs?: never[] })?.jobs ?? [];
    },
    agentsError(error) {
      console.error('[hub] agents.list error:', error);
    },
  });

  // (Removed) Personal-agent displayName sync from hub→gateway. Display name
  // now lives in gateway config (`agents.list[].identity.name`) and survives
  // restarts. /my-agent writes via config.patch directly.

  // Reload config if it was loaded before disconnect (e.g. after a save that
  // restarted the gateway). Dynamic import: if the config page was ever opened
  // the module is already loaded and this resolves instantly; otherwise
  // `loaded` is false and nothing happens.
  void import('$lib/state/config/config.svelte').then(({ configState, loadConfig }) => {
    if (current() && (configState.loaded || configState.loading))
      loadConfig(current).catch(() => {});
  });
}

function stopPolling() {
  stopSessionBootstrap?.();
  stopSessionBootstrap = null;
}

// ─── Binary Frame API ──────────────────────────────────────────────────────
type BinaryMessageHandler = (data: Uint8Array) => void;
const binaryListeners = new Set<BinaryMessageHandler>();

function notifyBinaryListeners(data: Uint8Array) {
  for (const handler of binaryListeners) {
    try {
      handler(data);
    } catch {
      /* ignore */
    }
  }
}

// TODO(phase-8): upstream a proper binary channel API to GatewayClient. Until
// then we reach into its private `ws` to attach a raw 'message' listener for
// the Yjs workshop sync channel.
type RawSocket = {
  binaryType?: string;
  readyState?: number;
  send?: (d: Uint8Array) => void;
  addEventListener?: (ev: string, fn: (e: MessageEvent) => void) => void;
  removeEventListener?: (ev: string, fn: (e: MessageEvent) => void) => void;
} | null;

function rawSocket(): RawSocket {
  const c = getClient();
  if (!c) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (c as unknown as { ws: RawSocket }).ws;
}

// The binary listener is bound per-socket. We track the socket + handler we
// wired so we can detach exactly that pair across reconnects (the socket is
// swapped on every reconnect, so a stale binding would leak / never fire).
let wiredBinarySocket: RawSocket = null;
let wiredBinaryHandler: ((e: MessageEvent) => void) | null = null;

/** Attach the binary message listener onto the current (freshly-opened) socket. */
function wireBinaryListener(): void {
  const sock = rawSocket();
  if (!sock || typeof sock.addEventListener !== 'function') return;
  // Already wired to this exact socket — nothing to do.
  if (wiredBinarySocket === sock && wiredBinaryHandler) return;
  // A different socket was wired before (shouldn't normally happen — onClose
  // tears down — but be defensive against double-open).
  teardownBinaryWiring();

  const handler = (ev: MessageEvent) => {
    if (ev.data instanceof ArrayBuffer) {
      notifyBinaryListeners(new Uint8Array(ev.data));
    }
  };
  sock.binaryType = 'arraybuffer';
  sock.addEventListener('message', handler);
  wiredBinarySocket = sock;
  wiredBinaryHandler = handler;
}

/** Detach the binary listener from the socket it was bound to. */
function teardownBinaryWiring(): void {
  if (
    wiredBinarySocket &&
    wiredBinaryHandler &&
    typeof wiredBinarySocket.removeEventListener === 'function'
  ) {
    wiredBinarySocket.removeEventListener('message', wiredBinaryHandler);
  }
  wiredBinarySocket = null;
  wiredBinaryHandler = null;
}

/** Send raw binary data through the WebSocket. */
export function sendBinary(data: Uint8Array): void {
  const sock = rawSocket();
  if (!sock || sock.readyState !== 1 /* OPEN */ || typeof sock.send !== 'function') return;
  sock.send(data);
}

/** Register a handler for incoming binary WebSocket messages. Returns unsubscribe function. */
export function onBinaryMessage(handler: BinaryMessageHandler): () => void {
  binaryListeners.add(handler);
  return () => {
    binaryListeners.delete(handler);
  };
}

/** Get whether the WebSocket is currently connected and ready. */
export function isWsReady(): boolean {
  const sock = rawSocket();
  return sock !== null && sock.readyState === 1; /* OPEN */
}

// ── Re-exports from sub-modules (see ./gateway/) ─────────────────────────────
export * from './gateway/prose';
export * from './gateway/debug-rpc';
export * from './gateway/whatsapp';
export * from './gateway/chat-rpc';
