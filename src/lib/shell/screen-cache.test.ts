import { describe, expect, it, vi } from 'vitest';
import {
  switchBootData,
  pageKey,
  ScreenCache,
  SCREEN_OWNER_HEADER,
  SCREEN_ROUTE_HEADER,
  servedDependencies,
  sessionFingerprint,
  withoutRootNode,
} from './screen-cache';

const ORIGIN = 'https://hub.test';
const APPOINTMENTS = '/(app)/pos/appointments';
const node = (deps: string[], value: string) => ({
  type: 'data',
  data: [{ v: 1 }, value],
  uses: { dependencies: deps },
});
/** Navigation to appointments from another POS page: root, (app) and /pos layouts skipped. */
const body = (value: string) =>
  JSON.stringify({
    type: 'data',
    nodes: [
      { type: 'skip' },
      { type: 'skip' },
      { type: 'skip' },
      node(['pos:appointments'], value),
    ],
  }) + '\n';
const dataUrl = (path = '/es/pos/appointments', mask = '0001') =>
  `${path}/__data.json?x-sveltekit-invalidated=${mask}`;

function harness(page = '/es/home') {
  let location = new URL(page, ORIGIN);
  let owner = 'user-a|org-1|g0';
  let value = 'a1';
  let fail = false;
  const base = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), ORIGIN);
    if (fail) throw new TypeError('offline');
    if (url.pathname.endsWith('/__data.json'))
      return new Response(body(value), {
        headers: { [SCREEN_OWNER_HEADER]: owner, [SCREEN_ROUTE_HEADER]: APPOINTMENTS },
      });
    return new Response(init?.method ?? 'GET');
  });
  let now = 0;
  const onStale = vi.fn();
  const onWrite = vi.fn();
  let session = 'sb-token=a';
  const cache = new ScreenCache(base as typeof fetch, () => location, {
    now: () => now,
    session: () => session,
    onStale,
    onWrite,
  });
  const read = async (url = dataUrl()) => {
    const text = await (await cache.fetch(url)).text();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve));
    return JSON.parse(text.split('\n')[0]).nodes[3].data[1] as string;
  };
  return {
    cache,
    base,
    read,
    onStale,
    onWrite,
    // The router finished a navigation to `path` (the address bar may show another URL).
    go: (path: string) => {
      location = new URL('/es/staff/alias~1', ORIGIN);
      cache.navigated(new URL(path, ORIGIN));
    },
    signIn: (cookie: string) => (session = cookie),
    set: (patch: { owner?: string; value?: string; now?: number; fail?: boolean }) => {
      owner = patch.owner ?? owner;
      value = patch.value ?? value;
      now = patch.now ?? now;
      fail = patch.fail ?? fail;
    },
  };
}

describe('screen cache', () => {
  it('shows a seen screen from its copy at once, then lets the refresh reach the network', async () => {
    const h = harness();
    expect(await h.read()).toBe('a1');
    h.set({ value: 'a2' });
    expect(await h.read()).toBe('a1');
    expect(h.base).toHaveBeenCalledTimes(1);
    const copy = h.cache.takeServed(new URL('/es/pos/appointments', ORIGIN));
    expect([...(copy?.deps ?? [])]).toEqual(['pos:appointments']);
    expect(copy?.guard).toBe(true);
    // The refresh is an invalidation of the page on screen: always the network.
    h.go('/es/pos/appointments');
    expect(await h.read()).toBe('a2');
    expect(h.base).toHaveBeenCalledTimes(2);
  });

  it('never shows a copy to another user, organization or simulation generation', async () => {
    for (const owner of ['user-b|org-1|g0', 'user-a|org-2|g0', 'user-a|org-1|g1']) {
      const h = harness();
      expect(await h.read()).toBe('a1');
      // Any data response that reveals a new owner empties the cache.
      h.set({ owner, value: 'other' });
      expect(await h.read('/es/home/__data.json?x-sveltekit-invalidated=0001')).toBe('other');
      expect(await h.read()).toBe('other');
      expect(h.base).toHaveBeenCalledTimes(3);
    }
  });

  it('serves no copy once the session cookies change, or when they cannot be read', async () => {
    const h = harness();
    await h.read();
    h.signIn('sb-token=b');
    h.set({ value: 'b1' });
    expect(await h.read()).toBe('b1');
    h.signIn('');
    expect(await h.read()).toBe('b1');
    expect(await h.read()).toBe('b1');
    expect(h.base).toHaveBeenCalledTimes(4);
  });

  it('forgets every copy on a write, on clear() and past the screen maximum age', async () => {
    const h = harness();
    await h.read();
    await h.cache.fetch('/api/pos/sales', { method: 'POST' });
    expect(h.onWrite).toHaveBeenCalled();
    await h.read();
    expect(h.base).toHaveBeenCalledTimes(3);

    // Telemetry is not a write: the POST reaches the network, the copy survives it.
    await h.cache.fetch('/ingest/e', { method: 'POST' });
    await h.read();
    expect(h.base).toHaveBeenCalledTimes(4);

    h.cache.clear();
    await h.read();
    expect(h.base).toHaveBeenCalledTimes(5);

    h.set({ now: 15 * 60_000 + 1 });
    await h.read();
    expect(h.base).toHaveBeenCalledTimes(6);
  });

  it('does not store a response to a request sent before a write', async () => {
    const h = harness();
    let release!: () => void;
    h.base.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return new Response(body('before-write'), {
        headers: { [SCREEN_OWNER_HEADER]: 'user-a|org-1|g0', [SCREEN_ROUTE_HEADER]: APPOINTMENTS },
      });
    });
    const pending = h.cache.fetch(dataUrl());
    await h.cache.fetch('/api/pos/sales', { method: 'POST' });
    release();
    await (await pending).text();
    expect(await h.read()).toBe('a1');
  });

  it('never answers an invalidation of the page on screen from a copy, whatever the address bar shows', async () => {
    const h = harness();
    await h.read();
    h.go('/es/pos/appointments');
    await h.read();
    await h.read();
    expect(h.base).toHaveBeenCalledTimes(3);
    // Leaving and coming back (link or back button) gets the copy again.
    h.go('/es/home');
    await h.read();
    expect(h.base).toHaveBeenCalledTimes(3);
  });

  it('keeps a copy on screen, reported stale, when its refresh fails', async () => {
    const h = harness();
    await h.read();
    await h.read();
    h.cache.takeServed(new URL('/es/pos/appointments', ORIGIN));
    h.go('/es/pos/appointments');
    h.set({ fail: true });
    expect(await h.read()).toBe('a1');
    expect(h.onStale).toHaveBeenCalledTimes(1);
  });

  it('hands the boot request to the router once, whatever node mask it asks for', async () => {
    const boot = Promise.resolve(
      new Response(body('boot'), { headers: { [SCREEN_OWNER_HEADER]: 'u|o|g' } }),
    );
    const base = vi.fn(async () => new Response(body('net')));
    const cache = new ScreenCache(base, () => new URL('/es/pos/appointments', ORIGIN), {
      boot: { url: '/es/pos/appointments/__data.json', response: boot },
    });
    const first = await (await cache.fetch(dataUrl('/es/pos/appointments', '0111'))).text();
    expect(first).toContain('boot');
    expect(base).not.toHaveBeenCalled();
    await cache.fetch(dataUrl('/es/pos/appointments', '0111'));
    expect(base).toHaveBeenCalledTimes(1);
  });
});

describe('cacheable bodies', () => {
  it('refuses copies that carry identity layouts, errors or nodes without a dependency', () => {
    const ok = body('x');
    expect([...(servedDependencies(ok) ?? [])]).toEqual(['pos:appointments']);
    const withAppLayout = JSON.stringify({
      type: 'data',
      nodes: [{ type: 'skip' }, node(['app:user'], 'x'), node(['pos:appointments'], 'x')],
    });
    expect(servedDependencies(withAppLayout)).toBeNull();
    const noDeps = JSON.stringify({
      type: 'data',
      nodes: [{ type: 'skip' }, { type: 'skip' }, node([], 'x')],
    });
    expect(servedDependencies(noDeps)).toBeNull();
    expect(servedDependencies(ok + JSON.stringify({ type: 'chunk', id: 1, error: {} }))).toBeNull();
    expect(servedDependencies(JSON.stringify({ type: 'redirect', location: '/login' }))).toBeNull();
  });

  it('stores a copy with the root layout skipped, so the live root data stays', () => {
    const rooted = JSON.stringify({
      type: 'data',
      nodes: [node(['app:user'], 'root'), { type: 'skip' }, node(['pos:sell'], 'x')],
    });
    const stored = withoutRootNode(rooted + '\n{"type":"chunk","id":1,"data":[1]}\n');
    expect(JSON.parse(stored.split('\n')[0]).nodes[0]).toEqual({ type: 'skip' });
    expect(stored.split('\n')[1]).toContain('chunk');
    expect([...(servedDependencies(stored) ?? [])]).toEqual(['pos:sell']);
  });

  it('identifies a page by path and query, not by router parameters', () => {
    expect(pageKey(new URL(`${ORIGIN}/es/crm/1/__data.json?x-sveltekit-invalidated=01&t=1`))).toBe(
      '/es/crm/1?t=1',
    );
    expect(pageKey(new URL(`${ORIGIN}/es/crm/1/?t=1`))).toBe('/es/crm/1?t=1');
  });
});

describe('switchBootData (F1 on server-rendered pages)', () => {
  const doc = (start: string) =>
    `<script>if ('%hub.bootData%' === 'off') return;</script><body><script>${start}</script></body>`;

  it('turns the early data request off when the page is server-rendered', () => {
    expect(switchBootData(doc('kit.start(app, element, {\n node_ids: [0, 1, 7],'))).toContain(
      "'off' === 'off'",
    );
  });

  it('leaves it on for a browser-rendered page', () => {
    expect(switchBootData(doc('kit.start(app, element);'))).toContain("'on' === 'off'");
  });

  it('lets the client router request Finance dashboard data', () => {
    expect(switchBootData(doc('kit.start(app, element);'), '/(app)/finances')).toContain(
      "'off' === 'off'",
    );
  });

  it('matches what the installed SvelteKit writes into the page', async () => {
    const { readFileSync } = await import('node:fs');
    const render = readFileSync(
      'node_modules/@sveltejs/kit/src/runtime/server/page/render.js',
      'utf8',
    );
    // Server-rendered pages append a hydrate object after `element`; others call kit.start(app, element).
    expect(render).toContain("const args = ['element'];");
    expect(render).toContain('kit.start(app, ${args.join');
    expect(render).toContain('args.push(`{');
  });
});

describe('sessionFingerprint (never keeps a cookie value)', () => {
  const token =
    'base64-eyJhY2Nlc3NfdG9rZW4iOiJzZWNyZXQtYWNjZXNzIiwicmVmcmVzaF90b2tlbiI6InNlY3JldCJ9';
  const cookies = `theme=dark; sb-127-auth-token=${token}; sb-127-auth-token-code-verifier=abc123def; other=1`;

  it('keeps the session cookie names and a digest, not the values', () => {
    const print = sessionFingerprint(cookies);
    expect(print).toContain('sb-127-auth-token#');
    expect(print).toContain('sb-127-auth-token-code-verifier#');
    expect(print).not.toContain(token);
    expect(print).not.toContain(token.slice(7, 30));
    expect(print).not.toContain('abc123def');
    expect(print).not.toContain('theme');
  });

  it('changes when a session cookie value changes, and not with cookie order or other cookies', () => {
    const print = sessionFingerprint(cookies);
    expect(sessionFingerprint(cookies.replace(token, token + 'x'))).not.toBe(print);
    expect(
      sessionFingerprint(
        `other=2; sb-127-auth-token-code-verifier=abc123def; sb-127-auth-token=${token}`,
      ),
    ).toBe(print);
  });

  it('is empty without a session cookie', () => {
    expect(sessionFingerprint('theme=dark; other=1')).toBe('');
    expect(sessionFingerprint('')).toBe('');
  });

  it('copies are stored under the digest: same cookies serve the copy, a new token does not', async () => {
    // A copy stores only what `session()` returns, so with this fingerprint no cookie value is kept.
    const h = harness();
    h.signIn(sessionFingerprint(cookies));
    expect(await h.read()).toBe('a1');
    h.set({ value: 'a2' });
    expect(await h.read()).toBe('a1');
    h.signIn(sessionFingerprint(cookies.replace(token, `${token}-rotated`)));
    h.set({ value: 'a3' });
    expect(await h.read()).toBe('a3');
  });
});
