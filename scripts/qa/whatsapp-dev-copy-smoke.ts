#!/usr/bin/env bun
/** Signed-in Communications regression. Run only inside the disposable Hub QA job. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { sealSecret } from '@minion-stack/db/crypto';
import {
  chromium,
  expect as browserExpect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import postgres from 'postgres';
import { WebSocketServer, type WebSocket } from 'ws';
import { validateQaDatabaseUrl } from './qa-database-guard';
import { parseEnvFile } from './snapshot-env';
import { assertLoopback } from './seed/db';
import { personaEmail } from './seed/ids';
import { ORG_BUSINESS, ORG_PERSONAL, SIMULATION_OWNER_TWO_ORGS } from './seed/tenancy';
import type { IngestRow } from '../../src/server/services/messages.service';

const out = 'test-results/whatsapp-dev-copy-browser';
const viewport = { width: 1280, height: 900 };
const expect = browserExpect.configure({ timeout: 30_000 });
const execGit = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const evidence = {
  checkout: execGit('rev-parse', 'HEAD'),
  tree: execGit('rev-parse', 'HEAD^{tree}'),
  // Read the raw commit headers: pretty formats omit parents in a shallow checkout.
  parents: [
    ...execGit('cat-file', '-p', 'HEAD')
      .split('\n\n', 1)[0]!
      .matchAll(/^parent ([0-9a-f]+)$/gm),
  ].map((match) => match[1]),
  viewport,
  transport: 'local synthetic gateway, normal GoTrue and real Hub routes',
  qualified: false,
  checks: [] as Array<{ name: string; evidence: Record<string, unknown> }>,
};
const base = 'http://127.0.0.1:5199';
const person = {
  operator: 'tenancy.user.platform-admin',
  owner: 'tenancy.user.owner',
  member: 'tenancy.user.staff',
  foreign: SIMULATION_OWNER_TWO_ORGS,
};
const digits = '12025550183'; // Reserved NANP fictional number.
const recipient = '12025550184';
const marker = 'qa-wa-' + randomUUID();
const ordinary = marker + '-primary';
const slot = 'dev-copy-' + randomUUID();
const altSlot = 'dev-copy-' + randomUUID();
const devId = randomUUID();
const localPrdId = randomUUID();
const incumbentId = randomUUID();
const alternateId = randomUUID();
const foreignPrdId = randomUUID();
const gatewayIds = [devId, localPrdId, incumbentId, alternateId, foreignPrdId];
const devClientId = 'whatsapp:' + slot + ':' + marker;
const prdClientId = 'whatsapp:' + ordinary + ':' + marker;
const noticeKey = ['wa-dev-copy', incumbentId, digits].join(':');
const refuseKey = (gatewayId: string, org: string) =>
  ['wa-claim-refused', digits, gatewayId, org].join(':');
const receiptKeys = [
  noticeKey,
  ...[localPrdId, alternateId].flatMap((id) => [
    refuseKey(id, ORG_BUSINESS),
    refuseKey(id, ORG_PERSONAL),
  ]),
];
const criticalNotices = async () =>
  (await notices()).filter((notice) => notice.severity === 'critical');
const tokens = new Map(gatewayIds.map((id) => [id, randomBytes(32).toString('base64url')]));
const secrets = [...tokens.values()];
let browser: Browser | undefined;
let sql: ReturnType<typeof postgres> | undefined;
let fixturesWritten = false;
let checkpoint = 'QA prerequisites';
const server = createServer((_req, res) => {
  res.statusCode = 404;
  res.end();
});
const wss = new WebSocketServer({ server });
let gatewayOrigin = '';
let mode: 'old' | 'compatible' = 'old';
const counts = { devPair: 0, normalPair: 0, sendRpc: 0, acceptedSend: 0, logout: 0 };
type Attempt = { id: string; socket: WebSocket };
const attempts: Attempt[] = [];
type Permit = { permitId: string; accountId: string; to: string; text: string };
const observed: { lastPermit?: Permit } = {};
const errors: Error[] = [];
let staleFrames = 0;
const emit = (attempt: Attempt, event: string, fields: Record<string, unknown>) =>
  attempt.socket.send(
    JSON.stringify({ type: 'event', event, payload: { channelId: attempt.id, ...fields } }),
  );

function gatewayPost(id: string, resource: 'claim' | 'ingest', data: Record<string, unknown>) {
  const path = resource === 'claim' ? '/api/gateway/whatsapp/claim' : '/api/messages/ingest';
  return fetch(base + path, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + tokens.get(id),
      'x-minion-server-id': id,
    },
    body: JSON.stringify(data),
  });
}
async function postResult(id: string, resource: 'claim' | 'ingest', data: Record<string, unknown>) {
  const response = await gatewayPost(id, resource, data);
  assert.equal(response.status, 200, resource + ' through the local gateway identity');
  return response.json();
}
const claimBody = (accountId: string, action: string) => ({ number: digits, accountId, action });

function startTransport() {
  wss.on('connection', (socket) => {
    let authenticated: string | undefined;
    const nonce = randomUUID();
    socket.send(
      JSON.stringify({
        type: 'event',
        event: 'connect.challenge',
        payload: { nonce, ts: Date.now() },
      }),
    );
    socket.on('message', (raw) => {
      void (async () => {
        const req = JSON.parse(raw.toString()) as {
          type: string;
          id: string;
          method: string;
          params: Record<string, unknown>;
        };
        assert.equal(req.type, 'req');
        const reply = (payload: unknown) =>
          socket.send(JSON.stringify({ type: 'res', id: req.id, ok: true, payload }));
        const refuse = (message: string) =>
          socket.send(
            JSON.stringify({
              type: 'res',
              id: req.id,
              ok: false,
              error: { code: 'INVALID_REQUEST', message },
            }),
          );
        if (req.method === 'connect') {
          const supplied = (req.params.auth as { token?: string } | undefined)?.token;
          authenticated = [...tokens].find(([, value]) => value === supplied)?.[0];
          if (!authenticated) {
            refuse('QA gateway identity required');
            return;
          }
          reply({
            type: 'hello-ok',
            protocol: 3,
            server: { version: 'qa-whatsapp-dev-copy', connId: randomUUID() },
            features: { methods: [], events: [] },
            snapshot: {
              presence: [],
              health: {},
              stateVersion: { presence: 0, health: 0 },
              uptimeMs: 0,
            },
            policy: { maxPayload: 100000, maxBufferedBytes: 100000, tickIntervalMs: 30000 },
          });
          return;
        }
        assert(authenticated, 'RPC reached unauthenticated fixture transport');
        if (req.method === 'whatsapp.devCopy.pair') {
          assert.equal(authenticated, devId);
          counts.devPair++;
          if (mode === 'old') {
            refuse('unknown method: whatsapp.devCopy.pair');
            return;
          }
          assert.match(String(req.params.channelId), /^dev-copy-[0-9a-f-]{36}$/);
          attempts.push({ id: String(req.params.channelId), socket });
          reply({ ok: true });
        } else if (req.method === 'channels.whatsapp.pair') {
          assert.equal(authenticated, localPrdId);
          counts.normalPair++;
          reply({ ok: false, message: 'QA ordinary pairing reached without a provider' });
        } else if (req.method === 'whatsapp.devCopy.send') {
          assert.equal(authenticated, devId);
          counts.sendRpc++;
          const { permitId, accountId, to, text } = req.params;
          assert(
            typeof permitId === 'string' && typeof to === 'string' && typeof text === 'string',
          );
          assert.equal(accountId, slot);
          const lastPermit = { permitId, accountId: slot, to, text };
          observed.lastPermit = lastPermit;
          assert.deepEqual(
            await postResult(devId, 'claim', {
              action: 'consume-dev-copy-send',
              ...lastPermit,
              text: 'tampered synthetic text',
            }),
            { authorized: false },
          );
          assert.deepEqual(
            await postResult(devId, 'claim', { action: 'consume-dev-copy-send', ...lastPermit }),
            { authorized: true },
          );
          counts.acceptedSend++;
          reply({ ok: true });
        } else if (req.method === 'channels.logout') {
          assert.equal(authenticated, devId);
          assert.deepEqual(req.params, { channel: 'whatsapp', accountId: slot });
          counts.logout++;
          assert.deepEqual(await postResult(devId, 'claim', claimBody(slot, 'release-dev-copy')), {
            released: true,
          });
          reply({ devCopy: true, cleared: true, remoteUnlinked: true });
        } else if (req.method === 'config.get') {
          reply({ config: {}, raw: '{}', hash: marker, valid: true });
        } else if (req.method === 'channels.status') {
          reply({ channels: {}, channelAccounts: {}, channelOrder: [] });
        } else {
          reply({});
        }
      })().catch((err: unknown) => {
        errors.push(err instanceof Error ? err : new Error('fixture RPC failed'));
        socket.close(1011, 'QA fixture failed');
      });
    });
  });
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      gatewayOrigin = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
      resolve();
    });
  });
}

function safeUrl(url: string, allowed: string[]) {
  return allowed.includes(new URL(url).origin);
}
async function login(
  key: string,
  password: string,
  supabaseOrigin: string,
): Promise<BrowserContext> {
  assert(browser);
  const context = await browser.newContext({
    viewport,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  await context.route('**/*', (route) =>
    safeUrl(route.request().url(), [base, supabaseOrigin])
      ? route.continue()
      : route.abort('blockedbyclient'),
  );
  // Leave approved loopback sockets native. Route only forbidden origins.
  await context.routeWebSocket(
    (url) => ![gatewayOrigin, base.replace(/^http/, 'ws')].includes(url.origin),
    (route) => route.close({ code: 1008, reason: 'QA loopback only' }),
  );
  const email = personaEmail(key);
  const auth = await context.request.post(base + '/api/auth/password-login', {
    data: { identifier: email, password },
  });
  assert.equal(auth.status(), 200, 'Canonical GoTrue sign-in for ' + key);
  const me = await context.request.get(base + '/api/me');
  assert.equal(me.status(), 200, 'Session found after login');
  assert.equal((await me.json()).email, email);
  return context;
}
const settings = base + '/en/settings?s=comms';
const endpoint = base + '/api/servers/' + devId + '/channels/whatsapp-dev-copies';
const devPanel = (page: Page) => page.getByRole('region', { name: 'WhatsApp dev copies' });
async function keyboardFocus(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 100; i++) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('Control not reachable with Tab');
}
async function activate(page: Page, target: Locator) {
  await keyboardFocus(page, target);
  await expect(target).toBeFocused();
  await page.keyboard.press('Enter');
}
async function activateMenuItem(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  await expect(target).toBeEnabled();
  // Dropdown follows the active-descendant menu pattern. DOM focus stays on
  // the menu container while native ArrowDown highlights the next item.
  const isActiveDescendant = () =>
    target.evaluate((item) => {
      const menu = item.closest('[role="menu"]');
      return (
        menu !== null &&
        menu === document.activeElement &&
        menu.getAttribute('aria-activedescendant') === item.id
      );
    });
  for (let move = 0; move <= 12; move++) {
    if (await isActiveDescendant()) {
      await page.keyboard.press('Enter');
      return;
    }
    if (move < 12) await page.keyboard.press('ArrowDown');
  }
  throw new Error('Menu item did not become the active descendant with ArrowDown');
}
async function selectBuild(page: Page, prior: 'PRD' | 'DEV') {
  await activate(
    page,
    page
      .getByRole('button', { name: 'Account menu', exact: true })
      .filter({ visible: true })
      .first(),
  );
  await activateMenuItem(
    page,
    page.getByRole('menuitem', { name: new RegExp('Build channel.*' + prior) }),
  );
  await page.keyboard.press('Escape');
  const before = prior.toLowerCase();
  await expect
    .poll(async () =>
      (await page.context().cookies(base)).some(
        (cookie) =>
          cookie.name === 'minion-build-channel' &&
          cookie.value === (before === 'prd' ? 'dev' : 'prd'),
      ),
    )
    .toBe(true);
}
async function witness(name: string, data: Record<string, unknown>, page?: Page) {
  evidence.checks.push({ name, evidence: data });
  if (page) await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
}
async function notices() {
  assert(sql);
  return sql.unsafe<
    { org_id: string; kind: string; severity: string; title: string; dedupe_key: string }[]
  >(
    'select org_id, kind, severity, title, dedupe_key from app_notifications where dedupe_key = any($1::text[]) order by dedupe_key',
    [receiptKeys],
  );
}
async function primaryIntact() {
  assert(sql);
  assert.deepEqual(
    [
      ...(await sql.unsafe(
        'select gateway_id, account_id from whatsapp_number_claims where number = $1',
        [digits],
      )),
    ],
    [{ gateway_id: incumbentId, account_id: ordinary }],
  );
}
async function copyCount(expected: number) {
  assert(sql);
  assert.equal(
    (
      await sql.unsafe(
        'select account_id, gateway_id from whatsapp_dev_copy_claims where number = $1',
        [digits],
      )
    ).length,
    expected,
  );
}
const row = (accountId: string, clientId: string): IngestRow => ({
  clientId,
  accountId,
  direction: 'inbound',
  channel: 'whatsapp',
  chatId: recipient + '@s.whatsapp.net',
  isGroup: false,
  senderId: recipient + '@s.whatsapp.net',
  senderName: null,
  senderHandle: null,
  isBot: false,
  content: 'QA echo ' + marker,
  messageId: marker,
  agentId: null,
  sessionKey: null,
  success: true,
  error: null,
  occurredAt: Date.now(),
  metadata: {},
});

await mkdir(out, { recursive: true });
try {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run only in the hosted disposable QA job');
  assert.equal(process.env.E2E_BASE_URL, base);
  assert.equal(process.env.AUTH_DISABLED, 'false');
  const auth = new URL(assertLoopback(process.env.PUBLIC_SUPABASE_URL, 'QA GoTrue'));
  assert.equal(auth.origin, 'http://127.0.0.1:54421');
  const db = validateQaDatabaseUrl(process.env.SUPABASE_DB_URL);
  assert.equal(db.hostname, '127.0.0.1');
  const qa = parseEnvFile(await readFile('.env.qa.local', 'utf8'));
  const password = qa.QA_SEED_PASSWORD;
  assert(password, 'Canonical QA personas were not seeded');
  secrets.push(password);
  for (const key of [
    'ENCRYPTION_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_DB_URL',
    'PUBLIC_SUPABASE_ANON_KEY',
  ]) {
    const value = process.env[key];
    if (value) secrets.push(value);
  }
  sql = postgres(db.href, { max: 1, onnotice: () => {} });
  const [guard] = await sql.unsafe<{ marker: string }[]>(
    'select shobj_description(oid, $1) as marker from pg_database where datname = current_database()',
    ['pg_database'],
  );
  assert.equal(guard?.marker, 'minion-hub-qa:v1');
  const applied = await sql.unsafe('select version from hub_migrations where version = $1', [
    '20261209080000',
  ]);
  assert.equal(applied.length, 1);
  assert.equal(
    (await sql.unsafe('select 1 from whatsapp_number_claims where number = $1', [digits])).length,
    0,
  );
  await startTransport();
  await sql.begin(async (tx) => {
    // A Dev copy needs the production holder in its own organisation, so the incumbent
    // shares ORG_BUSINESS, unleased (a lease is one per organisation and channel).
    // ORG_PERSONAL keeps a leased dev and prd pair for the foreign-organisation checks.
    for (const [id, org, channel, label, leased] of [
      [devId, ORG_BUSINESS, 'dev', 'QA Dev pairing', true],
      [localPrdId, ORG_BUSINESS, 'prd', 'QA ordinary pairing', true],
      [incumbentId, ORG_BUSINESS, 'prd', 'QA incumbent', false],
      [alternateId, ORG_PERSONAL, 'dev', 'QA alternate', true],
      [foreignPrdId, ORG_PERSONAL, 'prd', 'QA foreign organization', true],
    ] as const) {
      const secret = tokens.get(id);
      assert(secret);
      const sealed = sealSecret(secret);
      await tx.unsafe(
        'insert into gateway (id, org_id, name, url, token_ciphertext, token_iv, auth_mode, channel) values ($1,$2,$3,$4,$5,$6,$7,$8)',
        // url+org+channel is unique; the unleased incumbent is never dialled, so a path suffices.
        [
          id,
          org,
          label,
          gatewayOrigin + (leased ? '' : '/' + id),
          sealed.ciphertext,
          sealed.iv,
          'token',
          channel,
        ],
      );
      if (leased)
        await tx.unsafe(
          "insert into gateway_lease (org_id,channel,gateway_id,expires_at,last_healthy_at) values ($1,$2,$3,now()+interval '15 minutes',now())",
          [org, channel, id],
        );
    }
    const profiles = await tx.unsafe<{ id: string }[]>('select id from profiles where email = $1', [
      personaEmail(person.operator),
    ]);
    assert.equal(profiles.length, 1, 'Canonical operator profile required');
    for (const id of [devId, localPrdId])
      await tx.unsafe(
        'insert into user_gateway (profile_id,gateway_id,is_default) values ($1,$2,false)',
        [profiles[0]!.id, id],
      );
  });
  fixturesWritten = true;
  assert.deepEqual(await postResult(incumbentId, 'claim', claimBody(ordinary, 'claim')), {
    claimed: true,
  });
  browser = await chromium.launch({ headless: true });

  checkpoint = 'PRD and old gateway';
  const owner = await login(person.operator, password, auth.origin);
  const page = await owner.newPage();
  page.on('websocket', (socket) => {
    socket.on('framereceived', (frame) => {
      if (frame.payload.toString().includes('whatsapp-dev-copy-dummy/stale-different'))
        staleFrames++;
    });
  });
  await page.goto(settings);
  await expect(page).toHaveURL(/\/en\/settings\?s=comms$/);
  await expect(page.getByRole('heading', { name: 'WhatsApp', exact: true })).toBeVisible();
  await expect(devPanel(page)).toHaveCount(0);
  assert.equal((await owner.request.get(endpoint)).status(), 403);
  await witness('prd-isolation', { visibleDevPanel: false, directList: 403 }, page);
  await selectBuild(page, 'PRD');
  const panel = devPanel(page);
  await expect(panel).toBeVisible();
  const add = panel.getByRole('button', { name: 'Link a dev copy' });
  await keyboardFocus(page, add);
  const visual = await add.evaluate(async (element) => {
    await document.fonts.ready;
    const style = getComputedStyle(element);
    return {
      focused: element.matches(':focus-visible'),
      ring: style.outlineStyle !== 'none' || style.boxShadow !== 'none',
      styled: getComputedStyle(element.closest('section')!).paddingTop !== '0px',
      fonts: document.fonts.status,
    };
  });
  assert.deepEqual(visual, { focused: true, ring: true, styled: true, fonts: 'loaded' });
  await witness('dev-keyboard-focus', visual, page);
  await page.keyboard.press('Enter');
  await activate(page, panel.getByRole('button', { name: 'Start QR Pairing' }));
  await expect(panel.getByText(/unknown method: whatsapp.devCopy.pair/)).toBeVisible();
  assert.equal(counts.devPair, 1);
  assert.equal(counts.normalPair, 0);
  assert.equal(counts.sendRpc, 0);
  await copyCount(0);
  await witness('old-gateway-refused', { devPair: 1, legacyPair: 0, claims: 0, send: 0 }, page);

  checkpoint = 'compatible QR, stale attempt and authority';
  mode = 'compatible';
  const retry = panel.getByRole('button', { name: 'Retry' });
  await activate(page, retry);
  await expect.poll(() => attempts.length).toBe(1);
  const first = attempts[0]!;
  const qr = (attempt: Attempt, suffix: string) =>
    emit(attempt, 'channels.whatsapp.qr', {
      qrData: 'https://qa.invalid/whatsapp-dev-copy-dummy/' + suffix,
      expiresIn: 60,
    });
  qr(first, 'first');
  await expect(panel.locator('svg path').last()).toBeVisible();
  await expect(panel.getByText('Scan with WhatsApp', { exact: true })).toBeVisible();
  const firstPattern = await panel.locator('svg path').last().getAttribute('d');
  assert(firstPattern, 'First dummy QR rendered');
  const preflight = await gatewayPost(devId, 'claim', claimBody(slot, 'can-pair-dev-copy'));
  assert.deepEqual(await preflight.json(), { authorized: true, mode: 'dev-copy' });
  const refused = await postResult(devId, 'claim', {
    ...claimBody(slot, 'claim-dev-copy'),
    number: '12025550189',
  });
  assert.deepEqual(refused, { claimed: false }, 'An unheld number is refused without holder data');
  await copyCount(0);
  emit(first, 'channels.whatsapp.pairFailed', { message: 'Fixture refused this Dev attempt' });
  await expect(panel.getByText('Fixture refused this Dev attempt')).toBeVisible();
  await witness('compatible-attempt-refused', { copyCount: 0 }, page);
  await activate(page, retry);
  await expect.poll(() => attempts.length).toBe(2);
  const second = attempts[1]!;
  assert.notEqual(second.id, first.id);
  qr(second, 'current');
  const pattern = panel.locator('svg path').last();
  await expect(panel.getByText('Scan with WhatsApp', { exact: true })).toBeVisible();
  await expect.poll(() => pattern.getAttribute('d')).not.toBe(firstPattern);
  const currentPattern = await pattern.getAttribute('d');
  assert(currentPattern, 'Current dummy QR rendered');
  emit(first, 'channels.whatsapp.paired', { accountId: altSlot });
  qr(first, 'stale-different');
  await expect.poll(() => staleFrames).toBe(1);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(panel.getByText('Scan with WhatsApp', { exact: true })).toBeVisible();
  assert.equal(await pattern.getAttribute('d'), currentPattern);
  for (let i = 0; i < 2; i++)
    assert.deepEqual(
      await postResult(alternateId, 'claim', claimBody(altSlot, 'claim-dev-copy')),
      { claimed: false },
      "Another organisation's Dev gateway is refused without holder data",
    );
  await copyCount(0);
  // One critical notice per side, deduplicated across the retry, masked to the last digits.
  // The alerts finish after the refusal is answered.
  await expect.poll(async () => (await criticalNotices()).length).toBe(2);
  const devRefusal = await criticalNotices();
  assert.deepEqual(
    devRefusal.map((notice) => [notice.org_id, notice.dedupe_key]).sort(),
    [
      [ORG_BUSINESS, refuseKey(alternateId, ORG_BUSINESS)],
      [ORG_PERSONAL, refuseKey(alternateId, ORG_PERSONAL)],
    ].sort(),
  );
  assert(devRefusal.every((notice) => !notice.title.includes(digits)));
  assert.deepEqual(await postResult(devId, 'claim', claimBody(slot, 'claim-dev-copy')), {
    claimed: true,
    mode: 'dev-copy',
  });
  await primaryIntact();
  await copyCount(1);
  const info = (await notices()).filter((notice) => notice.severity === 'info');
  assert.equal(info.length, 1);
  assert.equal(info[0]!.severity, 'info');
  assert.equal(info[0]!.org_id, ORG_BUSINESS);
  assert(!info[0]!.title.includes(digits));
  const heldInOrg = { claimed: false, holder: { gateway: 'QA incumbent', accountId: ordinary } };
  for (let i = 0; i < 2; i++)
    assert.deepEqual(
      await postResult(localPrdId, 'claim', claimBody(ordinary, 'claim')),
      heldInOrg,
    );
  assert.deepEqual(
    await criticalNotices(),
    devRefusal,
    'A same-organisation duplicate raises no critical notice',
  );
  emit(second, 'channels.whatsapp.paired', { accountId: slot });
  await expect(panel.getByText('…' + digits.slice(-3), { exact: true })).toBeVisible();
  await expect(panel.getByText(digits, { exact: false })).toHaveCount(0);
  await witness(
    'one-masked-dev-copy',
    { copies: 1, incumbentUnchanged: true, info: 1, criticalDevRefusal: 2, criticalOrdinary: 0 },
    page,
  );

  checkpoint = 'manual send and canonical ingest';
  await activate(page, panel.getByRole('button', { name: 'Test message' }));
  const to = panel.getByRole('textbox', { name: 'Test recipient (international number)' });
  await keyboardFocus(page, to);
  await page.keyboard.type('+' + recipient);
  const text = panel.getByRole('textbox', { name: 'Test message text' });
  await keyboardFocus(page, text);
  await page.keyboard.type('QA-only direct text');
  await activate(page, panel.getByRole('button', { name: 'Send from Dev' }));
  await expect(panel.getByRole('status')).toContainText('WhatsApp accepted the test message.');
  assert.deepEqual(
    { sendRpc: counts.sendRpc, acceptedSend: counts.acceptedSend },
    { sendRpc: 1, acceptedSend: 1 },
  );
  const lastPermit = observed.lastPermit;
  assert(lastPermit);
  for (const data of [lastPermit, { ...lastPermit, text: 'changed QA text' }])
    assert.deepEqual(
      await postResult(devId, 'claim', { ...data, action: 'consume-dev-copy-send' }),
      { authorized: false },
    );
  for (const [toValue, status] of [
    [digits, 404],
    ['123@g.us', 400],
  ] as const)
    assert.equal(
      (
        await owner.request.post(endpoint, {
          data: { action: 'send', accountId: slot, to: toValue, text: 'QA-only' },
        })
      ).status(),
      status,
    );
  const devEcho = (await postResult(devId, 'ingest', {
    rows: [row(slot, devClientId)],
    patches: [{ clientId: devClientId, agentId: 'qa', sessionKey: 'qa' }],
  })) as { acceptedClientIds: string[]; patchedClientIds: string[] };
  assert.deepEqual(devEcho.acceptedClientIds, [devClientId]);
  assert.deepEqual(devEcho.patchedClientIds, [devClientId]);
  for (let i = 0; i < 2; i++) {
    const result = (await postResult(incumbentId, 'ingest', {
      rows: [row(ordinary, prdClientId)],
    })) as { acceptedClientIds: string[] };
    assert.deepEqual(result.acceptedClientIds, [prdClientId]);
  }
  const persisted = await sql.unsafe(
    'select client_id, gateway_id, org_id from messages where client_id = any($1::text[])',
    [[devClientId, prdClientId]],
  );
  assert.deepEqual(
    [...persisted],
    [{ client_id: prdClientId, gateway_id: incumbentId, org_id: ORG_BUSINESS }],
  );
  assert.equal(counts.sendRpc, 1);
  await witness(
    'authorized-manual-send',
    {
      sendRpc: 1,
      consume: 1,
      productionRows: 1,
      devRows: 0,
      fallback: 0,
      tamperRejectedBeforeConsumption: true,
    },
    page,
  );

  checkpoint = 'member, foreign organization and normal production pairing';
  const devSelection = { name: 'minion-build-channel', value: 'dev', url: base };
  // The root layout is ssr: false, so goto resolves on the shell. The (app)
  // layout load that links members to their org's gateways, and the client's
  // rewrite of the build-channel cookie to the org default, both land later.
  // Wait for both, then select Dev for the direct API reads (the menu switch
  // is platform-admin only).
  const settledInDev = async (context: BrowserContext) => {
    const settled = await context.newPage();
    await settled.goto(settings);
    await expect(
      settled
        .getByRole('button', { name: 'Account menu', exact: true })
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    await expect
      .poll(
        async () => (await context.cookies(base)).find((c) => c.name === devSelection.name)?.value,
      )
      .toBe('prd');
    await context.addCookies([devSelection]);
    return settled;
  };
  const normalOwner = await login(person.owner, password, auth.origin);
  await settledInDev(normalOwner);
  const ownerRead = await normalOwner.request.get(endpoint);
  assert.equal(ownerRead.status(), 200, 'Normal organization owner can read its Dev copy');
  assert.equal(((await ownerRead.json()) as { copies: unknown[] }).copies.length, 1);
  await normalOwner.close();
  for (const [key, org, denied] of [
    [person.member, ORG_BUSINESS, 403],
    [person.foreign, ORG_PERSONAL, 404],
  ] as const) {
    const deniedContext = await login(key, password, auth.origin);
    assert.equal(
      (
        await deniedContext.request.post(base + '/api/active-org', { data: { orgId: org } })
      ).status(),
      200,
    );
    const deniedPage = await settledInDev(deniedContext);
    assert.equal((await deniedContext.request.get(endpoint)).status(), denied);
    assert.equal(
      (
        await deniedContext.request.post(endpoint, { data: { action: 'remove', accountId: slot } })
      ).status(),
      denied,
    );
    await expect(devPanel(deniedPage)).toHaveCount(0);
    await expect(deniedPage.getByText('…' + digits.slice(-3), { exact: true })).toHaveCount(0);
    await witness(
      denied === 403 ? 'member-denied' : 'foreign-org-denied',
      { list: denied, mutation: denied },
      deniedPage,
    );
    await deniedContext.close();
  }
  await selectBuild(page, 'DEV');
  await expect(panel).toHaveCount(0);
  await expect(page.getByText('…' + digits.slice(-3), { exact: true })).toHaveCount(0);
  const group = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'WhatsApp', exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Add account', exact: true }) })
    .last();
  await activate(page, group.getByRole('button', { name: 'Add account', exact: true }));
  const dialog = page.getByRole('dialog', { name: 'Add account' });
  await activate(page, dialog.getByRole('button', { name: 'Start QR Pairing' }));
  await expect(dialog.getByText('QA ordinary pairing reached without a provider')).toBeVisible();
  assert.equal(counts.normalPair, 1);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await witness('ordinary-production-route', { legacyPair: 1, devPanelInPrd: false }, page);

  checkpoint = 'keyboard cancel and Dev-only removal';
  await selectBuild(page, 'PRD');
  await expect(panel.getByText('…' + digits.slice(-3), { exact: true })).toBeVisible();
  const remove = panel.getByRole('button', { name: 'Remove dev copy', exact: true });
  await activate(page, remove.first());
  await expect(panel.getByText('Remove only this Dev device?')).toBeVisible();
  await activate(page, panel.getByRole('button', { name: 'Cancel', exact: true }));
  await copyCount(1);
  assert.equal(counts.logout, 0);
  await activate(page, remove.first());
  await expect(remove).toHaveCount(2);
  await activate(page, remove.last());
  await expect(panel.getByRole('status')).toContainText('Dev copy removed.');
  await copyCount(0);
  await primaryIntact();
  assert.equal(counts.logout, 1);
  assert.equal(errors.length, 0, errors[0]?.message);
  await witness(
    'dev-only-removal',
    { logout: 1, cancelledLogout: 0, productionUnchanged: true },
    page,
  );
  evidence.qualified = true;
} catch (error) {
  let details = error instanceof Error ? error.message : 'Unknown QA failure';
  for (const value of secrets) if (value) details = details.split(value).join('[redacted]');
  await witness('failed', { checkpoint, reason: details.slice(0, 2200) });
  throw new Error(checkpoint + ': ' + details.slice(0, 2200));
} finally {
  try {
    await browser?.close();
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    server.close();
    if (sql && fixturesWritten) {
      await sql.unsafe('delete from messages where client_id = any($1::text[])', [
        [devClientId, prdClientId],
      ]);
      await sql.unsafe('delete from app_notifications where dedupe_key = any($1::text[])', [
        receiptKeys,
      ]);
      await sql.unsafe('delete from gateway where id = any($1::uuid[])', [gatewayIds]);
    }
  } catch {
    evidence.qualified = false;
    await witness('cleanup-failed', { checkpoint: 'owned disposable rows and transport' });
    process.exitCode = 1;
  } finally {
    await sql?.end({ timeout: 5 });
    await writeFile(join(out, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
    const files = (await readdir(out))
      .filter((file) => file.endsWith('.png') || file === 'result.json')
      .sort();
    const sums = await Promise.all(
      files.map(
        async (file) =>
          createHash('sha256')
            .update(await readFile(join(out, file)))
            .digest('hex') +
          '  ' +
          file,
      ),
    );
    await writeFile(join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
  }
}
