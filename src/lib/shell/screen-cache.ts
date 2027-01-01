/**
 * Browser half of page data (hub load speed spec, F1 + F2). It wraps `window.fetch`, which
 * SvelteKit's router uses for every `__data.json` request (navigations, hover preloads,
 * invalidations).
 *
 * F1: `app.html` starts the first page-data request while the app code is still loading. The
 * router's first matching request receives that response instead of starting a second one.
 *
 * F2: stale-while-revalidate for the screens in `SCREEN_POLICIES`. A navigation to a screen this
 * tab has already loaded gets the last copy at once. The router then invalidates the served nodes'
 * own dependencies, so the copy is replaced in place by fresh data. Rules:
 * - Memory only, like view-memory.ts: no records reach browser storage.
 * - Owner = the user, organization and role-simulation generation the SERVER asserts on each data
 *   response (`SCREEN_OWNER_HEADER`). An owner change empties the cache. A copy is served only to
 *   the owner that stored it, and only while the copy is younger than its screen's `maxAgeMs`.
 * - Any same-origin write empties the cache before it is sent and again when it returns.
 * - Copies never carry the root or `(app)` layout (identity, permissions, organization). Only
 *   nodes below them, each of which must declare a dependency so it can be refreshed. The root
 *   load reads `route.id`, so every navigation re-sends it; a copy stores it as `skip`, which makes
 *   the router keep the live root data (identical for every `(app)` screen).
 * - A request for the page already on screen (`invalidate`, refresh) always goes to the network.
 *   "On screen" is the URL of the last completed navigation (`navigated`), which is what the
 *   router's `invalidate` requests use; the address bar is not, because the hub rewrites it
 *   (spec 037 canonical aliases, shallow `replaceState`).
 *   If that refresh fails (offline, 5xx), the copy stays on screen and `onStale` reports it.
 * - Writes also empty the caches of the user's other tabs (`onWrite` → BroadcastChannel), and a
 *   tab that learns a new owner tells the others (`onOwner`), which then drop theirs.
 * - A copy is served only while the session cookies (`session()`) are the ones it was stored
 *   under: a sign-in elsewhere (OAuth callback, another tab) changes them before any response
 *   could reveal the new owner. No readable session, no copy.
 */

// TODO(handoff): two limits, see minion-meta proposals/2026-12-16-hub-load-speed-a-open-ends.md.
// (1) An owner change no browser script sees (the server recovers a stale `active_org`, a
// membership is revoked) is only noticed by the next data response, so one copy of a screen the
// user could see moments ago may show until its refresh lands. (2) Copies live in memory: a hard
// reload or a new tab starts empty; persisting them would put records in browser storage.
export const SCREEN_OWNER_HEADER = 'x-hub-screen-owner';
export const SCREEN_ROUTE_HEADER = 'x-hub-screen-route';

/**
 * F1 meets F5: a server-rendered page carries its data inline, so app.html's early data request
 * would be wasted there. SvelteKit writes `kit.start(app, element, {…hydrate…})` only into a
 * server-rendered document (`kit.start(app, element)` otherwise); the server sets app.html's
 * placeholder from that. The Finance dashboard loads through the client router.
 */
export function switchBootData(html: string, routeId?: string | null): string {
  const off = routeId === '/(app)/finances' || html.includes('kit.start(app, element, {');
  return html.replace('%hub.bootData%', off ? 'off' : 'on');
}

/** 32-bit FNV-1a over UTF-16 code units, from `seed`. */
function fnv1a(text: string, seed: number): string {
  let hash = seed;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Who this browser is signed in as, from `document.cookie`: each Supabase session cookie (`sb-…`)
 * as its name plus a 64-bit digest of its value. The values hold the access and refresh tokens,
 * so they are never kept, only compared through the digest. '' when there is no session cookie.
 */
export function sessionFingerprint(cookieHeader: string): string {
  return cookieHeader
    .split('; ')
    .filter((cookie) => cookie.startsWith('sb-'))
    .map((cookie) => {
      const eq = cookie.indexOf('=');
      const value = eq === -1 ? '' : cookie.slice(eq + 1);
      return `${eq === -1 ? cookie : cookie.slice(0, eq)}#${fnv1a(value, 0x811c9dc5)}${fnv1a(value, 0x050c5d1f)}`;
    })
    .sort()
    .join(' ');
}

const INVALIDATED_PARAM = 'x-sveltekit-invalidated';
const DATA_SUFFIX = '/__data.json';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Telemetry writes change no screen. */
const IGNORED_WRITES = /^\/(?:ingest|_vercel)(?:\/|$)/;
const MAX_BODY_CHARS = 2_000_000;
const MINUTE = 60_000;

export interface ScreenPolicy {
  /** Oldest copy that may still be shown while the fresh one loads. */
  maxAgeMs: number;
  /** The screen shows money, stock or bookings: it stays read-only until the fresh copy lands. */
  guard: boolean;
}

/** Opt-in screens by SvelteKit route id. */
export const SCREEN_POLICIES: Readonly<Record<string, ScreenPolicy>> = {
  '/(app)/home': { maxAgeMs: 15 * MINUTE, guard: false },
  '/(app)/pos/appointments': { maxAgeMs: 15 * MINUTE, guard: true },
  '/(app)/pos/sell': { maxAgeMs: 15 * MINUTE, guard: true },
  '/(app)/scheduling/calendar': { maxAgeMs: 15 * MINUTE, guard: true },
  '/(app)/crm/[contactId]': { maxAgeMs: 15 * MINUTE, guard: true },
};

export interface ServedCopy {
  /** Dependencies of the served nodes, as `URL.href`; invalidating them refreshes the copy. */
  deps: ReadonlySet<string>;
  guard: boolean;
}

interface Entry extends ServedCopy {
  owner: string;
  session: string;
  body: string;
  storedAt: number;
  maxAgeMs: number;
}

type Boot = { url: string; response: Promise<Response> };

export interface ScreenCacheOptions {
  /** The page-data request app.html started before the app code loaded (F1). */
  boot?: Boot | null;
  now?: () => number;
  limit?: number;
  /** A shown copy could not be refreshed and stays on screen. */
  onStale?: () => void;
  /** A same-origin write was sent; other tabs must forget their copies too. */
  onWrite?: () => void;
  /** This tab adopted a new server-asserted owner. */
  onOwner?: (owner: string) => void;
  /** Fingerprint of the browser's session cookies; '' when unreadable. */
  session?: () => string;
}

/** Page identity of a page or data URL: path without the data suffix or trailing slash, plus its
 *  own query (router parameters removed). */
export function pageKey(url: URL): string {
  const path = url.pathname.endsWith(DATA_SUFFIX)
    ? url.pathname.slice(0, -DATA_SUFFIX.length)
    : url.pathname.replace(/\/$/, '');
  const params = new URLSearchParams(url.search);
  params.delete(INVALIDATED_PARAM);
  params.delete('x-sveltekit-trailing-slash');
  const query = params.toString();
  return path + (query ? `?${query}` : '');
}

/** The body with the root layout node replaced by `skip`: the router then keeps its live copy. */
export function withoutRootNode(body: string): string {
  const newline = body.indexOf('\n');
  const first = newline < 0 ? body : body.slice(0, newline);
  try {
    const head = JSON.parse(first) as { type?: string; nodes?: unknown[] };
    if (head.type !== 'data' || !Array.isArray(head.nodes) || !head.nodes.length) return body;
    head.nodes[0] = { type: 'skip' };
    return JSON.stringify(head) + (newline < 0 ? '' : body.slice(newline));
  } catch {
    return body;
  }
}

/** Dependencies of a cacheable `__data.json` body, or null when the body must not be cached. */
export function servedDependencies(body: string): Set<string> | null {
  const deps = new Set<string>();
  const lines = body.split('\n').filter(Boolean);
  let head: { type?: string; nodes?: unknown[] };
  try {
    head = JSON.parse(lines[0] ?? '');
    for (const line of lines.slice(1)) if ('error' in JSON.parse(line)) return null;
  } catch {
    return null;
  }
  if (head.type !== 'data' || !Array.isArray(head.nodes)) return null;
  for (const [i, node] of head.nodes.entries()) {
    const n = node as { type?: string; uses?: { dependencies?: string[] } } | null;
    if (n === null || n.type === 'skip') continue;
    // Root and (app) layouts carry identity and permissions: never from a copy.
    if (i < 2 || n.type !== 'data' || !n.uses?.dependencies?.length) return null;
    for (const dep of n.uses.dependencies) deps.add(new URL(dep).href);
  }
  return deps.size ? deps : null;
}

export class ScreenCache {
  #owner: string | null = null;
  #epoch = 0;
  #entries = new Map<string, Entry>();
  #served: { key: string; copy: ServedCopy; body: string } | null = null;
  #refresh: { key: string; body: string } | null = null;
  /** Page key of the last completed navigation. */
  #current: string;
  #boot: Boot | null;
  readonly #now: () => number;
  readonly #limit: number;

  constructor(
    private readonly base: typeof fetch,
    private readonly location: () => URL,
    private readonly options: ScreenCacheOptions = {},
  ) {
    this.#boot = options.boot ?? null;
    this.#now = options.now ?? Date.now;
    this.#limit = options.limit ?? 24;
    this.#current = pageKey(location());
  }

  get owner(): string | null {
    return this.#owner;
  }

  clear(): void {
    this.#epoch += 1;
    this.#owner = null;
    this.#entries.clear();
    this.#served = null;
    this.#refresh = null;
  }

  /** A navigation completed: this page is now on screen. */
  navigated(page: URL): void {
    this.#current = pageKey(page);
  }

  /** The copy served for this page, once; the caller refreshes it. */
  takeServed(page: URL): ServedCopy | null {
    const served = this.#served;
    this.#served = null;
    this.#refresh = served && served.key === pageKey(page) ? served : null;
    return this.#refresh && served ? served.copy : null;
  }

  readonly fetch: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), this.location());
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (url.origin !== this.location().origin) return this.base(input, init);
    if (!SAFE_METHODS.has(method)) {
      if (IGNORED_WRITES.test(url.pathname)) return this.base(input, init);
      this.clear();
      this.options.onWrite?.();
      return this.base(input, init).finally(() => {
        this.clear();
        this.options.onWrite?.();
      });
    }
    if (method !== 'GET' || !url.pathname.endsWith(DATA_SUFFIX)) return this.base(input, init);

    const key = url.pathname + url.search;
    const page = pageKey(url);
    const epoch = this.#epoch;
    const boot = this.#boot;
    this.#boot = null;
    if (boot && pageKey(new URL(boot.url, url)) === page) {
      return boot.response.then((response) => this.#learn(response, epoch, key));
    }

    const onScreen = page === this.#current;
    const refresh = this.#refresh;
    if (refresh && onScreen && refresh.key === page) {
      this.#refresh = null;
      // Keep the copy on screen when its refresh fails; it is reported as stale, never as fresh.
      const keepCopy = () => {
        this.options.onStale?.();
        return new Response(refresh.body, { headers: { 'content-type': 'application/json' } });
      };
      return this.base(input, init).then(
        (response) => (response.status >= 500 ? keepCopy() : this.#learn(response, epoch, key)),
        keepCopy,
      );
    }

    const entry = this.#entries.get(key);
    if (entry && !onScreen) {
      const session = this.#session();
      if (
        entry.owner === this.#owner &&
        session &&
        entry.session === session &&
        this.#now() - entry.storedAt <= entry.maxAgeMs
      ) {
        this.#entries.delete(key);
        this.#entries.set(key, entry);
        this.#served = {
          key: page,
          copy: { deps: entry.deps, guard: entry.guard },
          body: entry.body,
        };
        return Promise.resolve(
          new Response(entry.body, { headers: { 'content-type': 'application/json' } }),
        );
      }
      this.#entries.delete(key);
    }
    const session = this.#session();
    return this.base(input, init).then((response) => this.#learn(response, epoch, key, session));
  };

  #session(): string {
    return this.options.session?.() ?? '';
  }

  #learn(response: Response, epoch: number, key: string, session = ''): Response {
    const owner = response.headers.get(SCREEN_OWNER_HEADER);
    // A response to a request sent before a write or owner change says nothing about now.
    if (epoch !== this.#epoch) return response;
    if (owner !== this.#owner) {
      this.clear();
      this.#owner = owner;
      if (owner) this.options.onOwner?.(owner);
    }
    const policy = SCREEN_POLICIES[response.headers.get(SCREEN_ROUTE_HEADER) ?? ''];
    if (owner && session && policy && response.ok)
      void this.#store(response.clone(), owner, session, policy, key);
    return response;
  }

  async #store(
    response: Response,
    owner: string,
    session: string,
    policy: ScreenPolicy,
    key: string,
  ) {
    const epoch = this.#epoch;
    let body: string;
    try {
      body = await response.text();
    } catch {
      return;
    }
    if (
      epoch !== this.#epoch ||
      owner !== this.#owner ||
      session !== this.#session() ||
      body.length > MAX_BODY_CHARS
    )
      return;
    body = withoutRootNode(body);
    const deps = servedDependencies(body);
    if (!deps) return;
    this.#entries.delete(key);
    this.#entries.set(key, { ...policy, owner, session, body, deps, storedAt: this.#now() });
    while (this.#entries.size > this.#limit)
      this.#entries.delete(this.#entries.keys().next().value!);
  }
}
