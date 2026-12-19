#!/usr/bin/env bun
/**
 * `bun scripts/qa/ssr-two-org-smoke.ts` — the server-rendered routes (hub load-speed F5:
 * `/pos/sell`, `/pos/appointments`) render one organisation's data, name and branding per
 * request. Two owners of different organisations request both pages concurrently, many times
 * interleaved; every document must be server-rendered and carry only its own organisation's
 * markers. A module-level value written while rendering one request would show up in the other.
 *
 * Writes (QA stack only): one sellable in organisation B, created once, so both sides have
 * catalogue rows of their own. Run against the dev server on the seeded loopback stack.
 */
import { matrixUuid, personaEmail, QA_PASSWORD } from './seed/ids';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5199';
if (!['127.0.0.1', 'localhost'].includes(new URL(BASE_URL).hostname))
  throw new Error(`refusing non-loopback E2E_BASE_URL ${BASE_URL}`);
const PASSWORD = process.env.QA_SEED_PASSWORD ?? QA_PASSWORD;
const ROUTES = ['/pos/sell', '/pos/appointments'];
/** Different languages too: the locale is per request (paraglide's handle), never module state. */
const LANG = { a: 'en', b: 'es' } as const;
const ROUNDS = Number(process.env.SSR_SMOKE_ROUNDS ?? 6);
const B_PRODUCT = 'SSR isolation probe (org B)';

class Session {
  private readonly jar = new Map<string, string>();
  constructor(readonly email: string) {}
  async call(path: string, init: RequestInit = {}, expect = 200): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (init.method && init.method !== 'GET') headers.set('origin', BASE_URL);
    const res = await fetch(`${BASE_URL}${path}`, { ...init, headers, redirect: 'manual' });
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) this.jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    if (res.status !== expect)
      throw new Error(
        `${this.email} ${init.method ?? 'GET'} ${path} -> ${res.status} (want ${expect})`,
      );
    return res;
  }
  post(path: string, body: unknown, expect = 200) {
    const headers = { 'content-type': 'application/json' };
    return this.call(path, { method: 'POST', headers, body: JSON.stringify(body) }, expect);
  }
  async sellableNames(): Promise<string[]> {
    const res = await this.call('/api/pos/sellables');
    const { sellables } = (await res.json()) as { sellables: { name: string }[] };
    return sellables.map((s) => s.name);
  }
}

/** Visible markup only: drops `<script>`/`<style>` so a hit means the server RENDERED it. */
const markup = (html: string) => html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, '');

async function main(): Promise<void> {
  const a = new Session(personaEmail('tenancy.user.owner'));
  const b = new Session(personaEmail('tenancy.user.branding-owner'));
  // Login is limited to 5 per minute per user, and the CI smokes around this one log in as the same
  // owner: wait out the window on a 429, and again before exiting, so this step never starves them.
  const LOGIN_WINDOW_MS = 61_000;
  let lastLogin = 0;
  for (const s of [a, b]) {
    const login = () =>
      s.post('/api/auth/password-login', { identifier: s.email, password: PASSWORD });
    await login().catch(async (e: Error) => {
      if (!/-> 429/.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, LOGIN_WINDOW_MS));
      await login();
    });
    lastLogin = Date.now();
  }
  // B works in the branding fixture whose hub name differs from its legal name.
  await b.post('/api/active-org', { orgId: matrixUuid('tenancy.branding.custom') });

  if (!(await b.sellableNames()).includes(B_PRODUCT))
    await b.post('/api/pos/sellables', { name: B_PRODUCT, unitPrice: 10, kind: 'service' }, 201);
  const aProducts = (await a.sellableNames()).filter((n) => n.length >= 8);
  if (!aProducts.length) throw new Error('organisation A has no sellables to look for');

  const own = {
    a: ['QA Business Org', a.email, ...aProducts],
    b: ['Shared Legal Organization', 'Clínica Faces', b.email, B_PRODUCT],
  };

  const jobs = Array.from({ length: ROUNDS }, () =>
    ROUTES.flatMap((route) => [
      { who: 'a' as const, route: `/${LANG.a}${route}`, s: a },
      { who: 'b' as const, route: `/${LANG.b}${route}`, s: b },
    ]),
  ).flat();
  const pages = await Promise.all(
    jobs.map(async (j) => ({ ...j, html: await (await j.s.call(j.route)).text() })),
  );

  const failures: string[] = [];
  for (const { who, route, html } of pages) {
    const other = who === 'a' ? own.b : own.a;
    for (const marker of other)
      if (html.includes(marker))
        failures.push(`${who} ${route}: contains the other org's "${marker}"`);
    if (!html.includes(own[who][0])) failures.push(`${who} ${route}: missing its own org name`);
    if (!html.includes(`<html lang="${LANG[who]}"`))
      failures.push(`${who} ${route}: wrong language`);
    if (!markup(html).includes(own[who][1]))
      failures.push(`${who} ${route}: identity not rendered`);
  }
  // The catalogue itself is in the server HTML, not only in the hydration data.
  for (const { who, route, html } of pages.filter((p) => p.route.endsWith('/pos/sell'))) {
    const product = who === 'a' ? aProducts[0] : B_PRODUCT;
    if (!markup(html).includes(product))
      failures.push(`${who} ${route}: "${product}" not rendered`);
  }

  if (failures.length) {
    console.error([...new Set(failures)].join('\n'));
    throw new Error(`${failures.length} cross-organisation or rendering failures`);
  }
  console.log(
    `[ssr-two-org] ${pages.length} concurrent documents, each server-rendered with only its own organisation`,
  );
  await new Promise((r) => setTimeout(r, Math.max(0, lastLogin + LOGIN_WINDOW_MS - Date.now())));
}

main().catch((e) => {
  console.error(`[ssr-two-org] FAILED — ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
