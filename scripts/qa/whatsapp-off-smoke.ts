#!/usr/bin/env bun
/**
 * Spec 168 owner rule, browser proof: switching WhatsApp off for an organisation hides it
 * across the Hub, other channels and other organisations keep working, and switching it on
 * brings history and pairing back. Real password login, RBAC, toggle route, persisted
 * switch and Hub routes; the only fixture is a loopback gateway and synthetic rows.
 * Run only inside the disposable Hub QA job.
 */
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
  type Page,
} from '@playwright/test';
import postgres from 'postgres';
import { WebSocketServer } from 'ws';
import { validateQaDatabaseUrl } from './qa-database-guard';
import { parseEnvFile } from './snapshot-env';
import { assertLoopback } from './seed/db';
import { personaEmail } from './seed/ids';
import { ORG_BUSINESS, ORG_PERSONAL, SIMULATION_OWNER_TWO_ORGS } from './seed/tenancy';

const out = 'test-results/whatsapp-off-browser';
const base = 'http://127.0.0.1:5199';
const viewport = { width: 1440, height: 900 };
const expect = browserExpect.configure({ timeout: 30_000 });
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();

// Synthetic data only: reserved fictional NANP numbers and marker text.
const marker = randomUUID().slice(0, 8);
const waText = `QA WhatsApp note ${marker}`;
const tgText = `QA Telegram note ${marker}`;
const otherOrgText = `QA second organisation note ${marker}`;
const waAccount = '12025550191';
const otherAccount = '12025550194';
const waChat = '+12025550192';
const otherChat = '+12025550193';
const duplicateWa = '+12025550196';
const tgChat = `qa-tg-${marker}`;
const gwBusiness = randomUUID();
const gwOther = randomUUID();
const gwDev = randomUUID();
const gwReplacement = randomUUID();
const gatewayIds = [gwBusiness, gwOther, gwDev, gwReplacement];
const contactId = randomUUID();
const duplicateId = randomUUID();
const blankId = randomUUID();
const fixtureContacts = [contactId, duplicateId, blankId];
const blankWa = '+12025550195';
const blankTg = 'qa-blank-tg-' + marker;
const storedJourney = `QA unproven Journey ${marker}`;
const ordinaryJourney = `QA recorded milestone ${marker}`;
const deniedExportRow = `QA other owner ${marker}`;
const independentPhone = '12025550190';
const clientPrefix = `qa-wa-off:${marker}:`;
const tokens = new Map(gatewayIds.map((id) => [id, randomBytes(32).toString('base64url')]));
const secrets: string[] = [...tokens.values()];
const person = {
  owner: 'tenancy.user.owner',
  staff: 'tenancy.user.staff',
  scopedExporter: 'tenancy.user.access-manager',
  otherOrgOwner: SIMULATION_OWNER_TWO_ORGS,
};

const evidence = {
  checkout: git('rev-parse', 'HEAD'),
  tree: git('rev-parse', 'HEAD^{tree}'),
  transport:
    'loopback synthetic gateway, normal GoTrue and real Hub routes; only assistant classification is a held synthetic response',
  qualified: false,
  surfaces: [] as Array<{ surface: string; phase: string; evidence: Record<string, unknown> }>,
};
let browser: Browser | undefined;
let sql: ReturnType<typeof postgres> | undefined;
let fixturesWritten = false;
let checkpoint = 'QA prerequisites';

// ---- loopback gateway: the plugin list, the per-org switch, the account catalog, pairing.
const counts = {
  orgSet: [] as Array<{ orgId: string; enabled: boolean }>,
  chat: [] as string[],
  pair: 0,
};
const errors: Error[] = [];
const server = createServer((request, response) => {
  if (request.url?.startsWith('/plugins/whatsapp/ui/index.html')) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      '<!doctype html><html lang="en"><title>QA WhatsApp settings</title><body><h1>QA WhatsApp settings</h1></body></html>',
    );
    return;
  }
  response.statusCode = 404;
  response.end();
});
const wss = new WebSocketServer({ server });
let gatewayOrigin = '';
let omitWhatsAppManifest = false;

function pluginEntries() {
  const entry = (pluginId: string, title: string, slot: string) => ({
    pluginId,
    slot,
    title,
    description: `${title} (QA loopback gateway)`,
    entrypoint: 'index.html',
    icon: pluginId,
    category: 'channel',
    status: 'loaded',
    enabled: true,
    configEnabled: true,
    // Exercise persisted Hub authority even if the gateway manifest still says On.
    orgEnabled: true,
  });
  return ['settings.plugins', 'plugins.controlCenter'].flatMap((slot) => [
    entry('whatsapp', 'WhatsApp', slot),
    entry('telegram', 'Telegram', slot),
  ]);
}

function startTransport() {
  wss.on('connection', (socket) => {
    let authenticated: string | undefined;
    socket.send(
      JSON.stringify({
        type: 'event',
        event: 'connect.challenge',
        payload: { nonce: randomUUID(), ts: Date.now() },
      }),
    );
    socket.on('message', (raw) => {
      try {
        const req = JSON.parse(raw.toString()) as {
          type: string;
          id: string;
          method: string;
          params: Record<string, unknown>;
        };
        assert.equal(req.type, 'req');
        const reply = (payload: unknown) =>
          socket.send(JSON.stringify({ type: 'res', id: req.id, ok: true, payload }));
        if (req.method === 'connect') {
          const supplied = (req.params.auth as { token?: string } | undefined)?.token;
          authenticated = [...tokens].find(([, value]) => value === supplied)?.[0];
          if (!authenticated) {
            socket.send(
              JSON.stringify({
                type: 'res',
                id: req.id,
                ok: false,
                error: { code: 'INVALID_REQUEST', message: 'QA gateway identity required' },
              }),
            );
            return;
          }
          reply({
            type: 'hello-ok',
            protocol: 3,
            server: { version: 'qa-whatsapp-off', connId: randomUUID() },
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
        if (req.method === 'plugins.ui.list') {
          reply({
            entries: pluginEntries().filter(
              (entry) => !omitWhatsAppManifest || entry.pluginId !== 'whatsapp',
            ),
          });
        } else if (req.method === 'plugins.org.set') {
          const { pluginId, orgId, enabled } = req.params as {
            pluginId: string;
            orgId: string;
            enabled: boolean;
          };
          assert.equal(
            authenticated,
            gwBusiness,
            'the toggle reaches the org build-channel gateway',
          );
          assert.equal(pluginId, 'whatsapp');
          counts.orgSet.push({ orgId, enabled });
          reply({ ok: true, restartRequired: false });
        } else if (req.method === 'chat.send') {
          assert.equal(authenticated, gwBusiness);
          assert.equal(req.params.deliver, false);
          assert.equal(typeof req.params.message, 'string');
          counts.chat.push(String(req.params.message));
          reply({ runId: req.params.idempotencyKey });
        } else if (req.method === 'chat.history') {
          reply({ messages: [] });
        } else if (req.method === 'channels.status') {
          const business = authenticated === gwBusiness;
          reply({
            channels: {},
            channelOrder: ['whatsapp'],
            channelAccounts: {
              whatsapp: [
                {
                  accountId: business ? waAccount : otherAccount,
                  orgIds: [business ? ORG_BUSINESS : ORG_PERSONAL],
                  name: 'QA front desk',
                  enabled: true,
                  linked: true,
                },
              ],
            },
          });
        } else if (req.method === 'channels.whatsapp.pair') {
          assert.equal(authenticated, gwBusiness);
          counts.pair++;
          reply({ ok: false, message: 'QA pairing reached the gateway' });
        } else if (req.method === 'config.get') {
          reply({ config: {}, raw: '{}', hash: marker, valid: true });
        } else {
          reply({});
        }
      } catch (err) {
        errors.push(err instanceof Error ? err : new Error('fixture RPC failed'));
        socket.close(1011, 'QA fixture failed');
      }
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

async function login(key: string, password: string, authOrigin: string): Promise<BrowserContext> {
  assert(browser);
  const context = await browser.newContext({
    viewport,
    locale: 'en-US',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  // Limit the signed-in browser to the disposable Hub, GoTrue and its loopback gateway.
  await context.route('**/*', (route) =>
    [base, authOrigin, gatewayOrigin.replace(/^ws/, 'http')].includes(
      new URL(route.request().url()).origin,
    )
      ? route.continue()
      : route.abort('blockedbyclient'),
  );
  await context.routeWebSocket(
    (url) =>
      ![gatewayOrigin, base.replace(/^http/, 'ws'), authOrigin.replace(/^http/, 'ws')].includes(
        url.origin,
      ),
    (route) => route.close({ code: 1008, reason: 'QA loopback only' }),
  );
  // The Home dock opens collapsed in a fresh profile; set the person's own saved
  // "panel open" preference so its conversation rows render.
  await context.addInitScript(() => localStorage.setItem('minion-agent-notes-open', '1'));
  const email = personaEmail(key);
  const auth = await context.request.post(base + '/api/auth/password-login', {
    data: { identifier: email, password },
  });
  assert.equal(auth.status(), 200, 'Canonical GoTrue sign-in for ' + key);
  const me = await context.request.get(base + '/api/me');
  assert.equal(me.status(), 200);
  assert.equal((await me.json()).email, email);
  return context;
}

async function record(surface: string, phase: string, data: Record<string, unknown>, page?: Page) {
  evidence.surfaces.push({ surface, phase, evidence: data });
  if (page)
    await page.screenshot({
      path: join(out, `${phase}-${surface}.png`),
      animations: 'disabled',
    });
}

/** The user returns to an already-open tab: the real focus path the switch watcher listens to. */
async function returnTo(page: Page) {
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

const dockOf = (page: Page) =>
  page.getByRole('complementary', { name: 'Recent conversations across channels' });

const contextChip = (page: Page, channel: 'whatsapp' | 'telegram') =>
  page
    .locator('.chat-input')
    .getByText(`QA ${channel === 'whatsapp' ? 'wa' : 'tg'} ${marker} · ${channel}`, {
      exact: true,
    });

type HeldRouteWindow = Window & {
  qaHeldRoute?: { text: string; release: () => void };
};

async function prepareAssistantTurn(
  context: BrowserContext,
  channel: 'whatsapp' | 'telegram',
  preview: string,
) {
  const tab = await context.newPage();
  await tab.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const requestUrl = new URL(input instanceof Request ? input.url : input, location.href);
      if (requestUrl.origin !== location.origin || requestUrl.pathname !== '/api/assistant/route')
        return fetch(input, init);
      const request = new Request(input instanceof Request ? input : requestUrl, init);
      const { text } = (await request.json()) as { text: string };
      return new Promise((resolve) => {
        // Deliberately deliver even after abort, as a late classifier response might.
        (window as HeldRouteWindow).qaHeldRoute = {
          text,
          release: () => resolve(Response.json({ decision: null, attempt: null })),
        };
      });
    };
  });
  await tab.goto(base + '/en/home');
  const input = tab.getByRole('textbox', { name: 'Chat with your agent' });
  const row = dockOf(tab).locator('[draggable="true"]').filter({ hasText: preview });
  await expect(row).toBeVisible();
  const transfer = await tab.evaluateHandle(() => new DataTransfer());
  await row.dispatchEvent('dragstart', { dataTransfer: transfer });
  await input.dispatchEvent('drop', { dataTransfer: transfer });
  await transfer.dispose();
  await expect(contextChip(tab, channel)).toBeVisible();
  await input.fill(`QA held assistant ${channel} ${marker}`);
  // A freshly opened tab can render the dock before its gateway socket is ready.
  await expect
    .poll(async () => {
      if (!(await tab.evaluate(() => Boolean((window as HeldRouteWindow).qaHeldRoute))))
        await input.press('Enter');
      return tab.evaluate(() => (window as HeldRouteWindow).qaHeldRoute?.text);
    })
    .toContain(preview);
  await expect(tab.getByRole('button', { name: 'Stop generating', exact: true })).toBeVisible();
  return tab;
}
const threadRead = (chatId: string, channel = 'whatsapp') =>
  `${base}/api/messages?view=thread&channel=${channel}&chatId=${encodeURIComponent(chatId)}`;

async function switchRow() {
  assert(sql);
  return [
    ...(await sql.unsafe<{ disabled: boolean }[]>(
      'select disabled from plugin_org_disabled where org_id = $1 and gateway_id = any($2::uuid[]) and plugin_id = $3',
      [ORG_BUSINESS, [gwBusiness, gwDev, gwReplacement], 'whatsapp'],
    )),
  ];
}

await mkdir(out, { recursive: true });
try {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run only in the hosted disposable QA job');
  assert.equal(process.env.E2E_BASE_URL, base);
  const auth = new URL(assertLoopback(process.env.PUBLIC_SUPABASE_URL, 'QA GoTrue'));
  assert.equal(auth.origin, 'http://127.0.0.1:54421');
  const db = validateQaDatabaseUrl(process.env.SUPABASE_DB_URL);
  assert.equal(db.hostname, '127.0.0.1');
  const qa = parseEnvFile(await readFile('.env.qa.local', 'utf8'));
  const password = qa.QA_SEED_PASSWORD;
  assert(password, 'Canonical QA personas were not seeded');
  secrets.push(password);
  for (const key of ['ENCRYPTION_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL']) {
    const value = process.env[key];
    if (value) secrets.push(value);
  }
  sql = postgres(db.href, { max: 1, onnotice: () => {} });
  const [guard] = await sql.unsafe<{ marker: string }[]>(
    'select shobj_description(oid, $1) as marker from pg_database where datname = current_database()',
    ['pg_database'],
  );
  assert.equal(guard?.marker, 'minion-hub-qa:v1');
  await startTransport();

  // ---- disposable QA-only synthetic rows (removed in finally).
  await sql.begin(async (tx) => {
    for (const [id, org, label, channel, suffix] of [
      [gwBusiness, ORG_BUSINESS, 'QA WhatsApp off (business)', 'prd', ''],
      [gwOther, ORG_PERSONAL, 'QA WhatsApp off (second organisation)', 'prd', ''],
      [gwDev, ORG_BUSINESS, 'QA WhatsApp off (dev)', 'dev', '/dev'],
      [gwReplacement, ORG_BUSINESS, 'QA WhatsApp off (replacement)', 'prd', '/replacement'],
    ] as const) {
      const sealed = sealSecret(tokens.get(id)!);
      await tx.unsafe(
        'insert into gateway (id, org_id, name, url, token_ciphertext, token_iv, auth_mode, channel) values ($1,$2,$3,$4,$5,$6,$7,$8)',
        [id, org, label, gatewayOrigin + suffix, sealed.ciphertext, sealed.iv, 'token', channel],
      );
      if (id !== gwReplacement)
        await tx.unsafe(
          "insert into gateway_lease (org_id,channel,gateway_id,expires_at,last_healthy_at) values ($1,$2,$3,now()+interval '30 minutes',now())",
          [org, channel, id],
        );
    }
    for (const [key, id] of [
      [person.owner, gwBusiness],
      [person.staff, gwBusiness],
      [person.otherOrgOwner, gwOther],
    ] as const) {
      const [profile] = await tx.unsafe<{ id: string }[]>(
        'select id from profiles where email = $1',
        [personaEmail(key)],
      );
      assert(profile, 'Canonical persona profile required: ' + key);
      await tx.unsafe(
        'insert into user_gateway (profile_id,gateway_id,is_default) values ($1,$2,false) on conflict do nothing',
        [profile.id, id],
      );
    }
    for (const [id, type, label] of [
      [`qa-wa-off-wa-${marker}`, 'whatsapp', 'QA front desk'],
      [`qa-wa-off-tg-${marker}`, 'telegram', 'QA bot'],
    ] as const)
      await tx.unsafe(
        "insert into channels (id, tenant_id, gateway_id, type, label, status) values ($1,$2,$3,$4,$5,'active')",
        [id, ORG_BUSINESS, gwBusiness, type, label],
      );
    const [staffProfile] = await tx.unsafe<{ id: string }[]>(
      'select id from profiles where email = $1',
      [personaEmail(person.staff)],
    );
    assert(staffProfile, 'CRM member fixture profile');
    const [exportProfile] = await tx<{ id: string }[]>`
      select id from profiles where email = ${personaEmail(person.scopedExporter)}
    `;
    assert(exportProfile, 'Scoped CSV fixture profile');
    const [exportRule] = await tx`
      update permission_rules set can_export = true
      where org_id = ${ORG_BUSINESS} and role_key = 'custom-qa-access' and module = 'crm'
        and can_view and if_owner and field_level = 0 and can_export is false
      returning role_key
    `;
    assert(exportRule, 'Seeded CRM owner and field restrictions must exist');
    for (const [id, name] of [
      [contactId, `QA contact ${marker}`],
      [duplicateId, `QA contact ${marker}`],
      [blankId, '.'],
    ])
      await tx.unsafe(
        "insert into crm_contacts (id, org_id, display_name, source, owner_id) values ($1,$2,$3,'manual',$4)",
        [id, ORG_BUSINESS, name, id === contactId ? exportProfile.id : staffProfile.id],
      );
    await tx`
      update crm_contacts set custom_fields = ${tx.json({
        telefono: independentPhone,
        _journey: [{ type: 'ai', label: storedJourney }],
        journey_note: ordinaryJourney,
      })}
      where id = ${contactId}
    `;
    await tx`
      update crm_contacts set custom_fields = ${tx.json({ journey_note: deniedExportRow })}
      where id = ${duplicateId}
    `;
    for (const [id, channel, external] of [
      [contactId, 'whatsapp', waChat],
      [contactId, 'telegram', tgChat],
      [duplicateId, 'whatsapp', duplicateWa],
      [blankId, 'whatsapp', blankWa],
      [blankId, 'telegram', blankTg],
    ])
      await tx.unsafe(
        'insert into crm_contact_identities (org_id, contact_id, channel, external_id) values ($1,$2,$3,$4)',
        [ORG_BUSINESS, id, channel, external],
      );
  });
  fixturesWritten = true;
  // Messages arrive the way a gateway delivers them: the real ingest route, which stamps the
  // organisation from the gateway identity and invalidates the Hub's message caches.
  const ingest = async (gateway: string, rows: Array<Record<string, unknown>>) => {
    const response = await fetch(base + '/api/messages/ingest', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + tokens.get(gateway),
        'x-minion-server-id': gateway,
      },
      body: JSON.stringify({ rows }),
    });
    assert.equal(response.status, 200, 'ingest through the loopback gateway identity');
    const { acceptedClientIds } = (await response.json()) as { acceptedClientIds: string[] };
    assert.deepEqual([...acceptedClientIds].sort(), rows.map((r) => String(r.clientId)).sort());
  };
  const row = (
    suffix: string,
    channel: string,
    account: string,
    chat: string,
    content: string,
    occurredAt = Date.now() - 60_000,
  ) => ({
    clientId: clientPrefix + suffix,
    accountId: account,
    direction: 'inbound',
    channel,
    chatId: chat,
    isGroup: false,
    senderId: chat,
    senderName: `QA ${suffix} ${marker}`,
    senderHandle: null,
    isBot: false,
    content,
    messageId: clientPrefix + suffix,
    agentId: null,
    sessionKey: null,
    success: true,
    error: null,
    occurredAt,
    metadata: {},
  });
  const firstWhatsAppAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  const firstTelegramAt = firstWhatsAppAt - 30_000;
  await ingest(gwBusiness, [
    row('wa', 'whatsapp', waAccount, waChat, waText, firstWhatsAppAt),
    row('tg', 'telegram', 'qa-bot', tgChat, tgText, firstTelegramAt),
    row('wa-only', 'whatsapp', waAccount, blankWa, `QA WhatsApp-only activity ${marker}`),
  ]);
  await ingest(gwOther, [row('other', 'whatsapp', otherAccount, otherChat, otherOrgText)]);
  browser = await chromium.launch({ headless: true });

  // ---- BEFORE: WhatsApp on, plus Telegram, in the business organisation.
  checkpoint = 'before: WhatsApp on';
  const admin = await login(person.owner, password, auth.origin);
  assert.deepEqual(await (await admin.request.get(base + '/api/plugins/whatsapp-switch')).json(), {
    enabled: true,
  });
  const exportTab = await admin.newPage();
  const exportUrl = `${base}/api/crm/contacts/export.csv?search=${marker}`;
  const exportColumns =
    'name,channels,msgs,inbound,outbound,recent,meta:telefono,meta:journey_note';
  const checkExport = async (
    phase: 'before' | 'off' | 'on',
    lastContact: number,
    count: number,
  ) => {
    const enabled = phase !== 'off';
    const response = await admin.request.get(
      `${exportUrl}&channel=whatsapp,telegram&sort=frequency&columns=${exportColumns},meta:_journey`,
    );
    assert.equal(response.status(), 200);
    const [header, ...rows] = (await response.text()).trim().split('\r\n');
    const mixed = rows.find((line) => line.includes(ordinaryJourney));
    assert(mixed, 'Matching mixed-channel contact is exported');
    assert.equal(
      rows.some((line) => line.includes(deniedExportRow)),
      enabled,
    );
    assert.equal(header.endsWith(',_journey'), enabled);
    assert.equal(mixed.includes(storedJourney), enabled);
    const channels = enabled ? '"telegram, whatsapp"' : 'telegram';
    const prefix = `QA contact ${marker},${channels},${count},${count},0,`;
    assert(mixed.startsWith(prefix), 'Visible channel and count projection');
    assert.equal(Date.parse(mixed.slice(prefix.length).split(',')[0]), lastContact);
    assert(mixed.includes(`,${independentPhone},${ordinaryJourney}`));

    const defaults = await admin.request.get(`${exportUrl}&channel=telegram`);
    assert.equal(defaults.status(), 200);
    const [defaultHeader, defaultRow] = (await defaults.text()).trim().split('\r\n');
    assert.equal(defaultHeader, 'Contact,Score,Stage,Channels,Last contact');
    assert(defaultRow.includes(`,${channels},`));
    assert.equal(Date.parse(defaultRow.slice(defaultRow.lastIndexOf(',') + 1)), lastContact);

    await exportTab.goto(`${base}/en/crm/customers?q=${marker}&f.channel=telegram`);
    await expect(exportTab.getByText(`QA contact ${marker}`, { exact: true })).toBeVisible();
    await exportTab.getByRole('button', { name: 'Export', exact: true }).click();
    const dialog = exportTab.getByRole('dialog', { name: 'Export customers' });
    const journey = dialog.getByRole('button', { name: 'Journey', exact: true });
    await expect(journey).toHaveCount(enabled ? 1 : 0);
    const selectColumn = async (name: string) => {
      const option = dialog.getByRole('button', { name, exact: true });
      if (!(await option.locator('.cbx.on').count())) await option.click();
    };
    await selectColumn('Channels');
    await selectColumn('Phone');
    if (enabled) await selectColumn('Journey');
    const pending = exportTab.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Export 1 rows', exact: true }).click();
    const download = await pending;
    assert.match(download.suggestedFilename(), /^customers-.*\.csv$/);
    const csv = await readFile(await download.path(), 'utf8');
    assert(csv.includes(independentPhone));
    assert(csv.includes(`,${channels},`) || csv.trimEnd().endsWith(`,${channels}`));
    assert.equal(csv.includes(storedJourney), enabled);
    assert(!csv.includes(deniedExportRow));
    await record('customers-export', phase, {
      actionDownload: true,
      channels: enabled ? ['telegram', 'whatsapp'] : ['telegram'],
      total: count,
      inbound: count,
      outbound: 0,
      projectedRecent: true,
      whatsappOnlyMatch: enabled,
      storedJourney: enabled,
      journeySelectable: enabled,
      independentPhone: true,
    });
  };
  checkpoint = 'before: Customers export';
  await checkExport('before', firstWhatsAppAt, 2);
  checkpoint = 'before: WhatsApp on';
  const dashboardTab = await admin.newPage();
  const activeCount = async () => {
    await dashboardTab.goto(base + '/en/crm?range=7d');
    const active = dashboardTab
      .locator('a.kpi')
      .filter({ hasText: 'Active (7d)' })
      .locator('.kpi-val');
    await expect(active).toHaveText(/^[\d,.]+$/);
    return Number((await active.innerText()).replace(/\D/g, ''));
  };
  const dashboardOn = await activeCount();
  const journeyDetail = async (enabled: boolean) => {
    const response = await admin.request.get(base + `/api/crm/contacts/${contactId}`);
    assert.equal(response.status(), 200);
    const body = (await response.json()) as { contact: { customFields: Record<string, unknown> } };
    assert.equal(body.contact.customFields.telefono, independentPhone);
    assert.equal(JSON.stringify(body).includes(storedJourney), enabled);
  };
  await journeyDetail(true);

  const waTab = await admin.newPage();
  await waTab.goto(base + '/en/channels/whatsapp');
  await waTab.getByRole('link').filter({ hasText: waText }).click();
  const composer = waTab.getByRole('textbox', { name: 'Message' });
  await expect(composer).toBeVisible();
  await composer.fill('QA draft, never sent');
  await expect(waTab.getByTestId('wa-bubble').filter({ hasText: waText })).toBeVisible();
  await record('whatsapp-page', 'before', { chatListed: true, composerOpen: true }, waTab);

  const homeTab = await admin.newPage();
  // Observe (never alter) what the Home tab receives over Supabase Realtime.
  const realtimeFrames: string[] = [];
  homeTab.on('websocket', (socket) => {
    if (!socket.url().includes('/realtime/')) return;
    socket.on('framereceived', (frame) => realtimeFrames.push(String(frame.payload)));
  });
  await homeTab.goto(base + '/en/home');
  await expect(dockOf(homeTab).getByText(waText)).toBeVisible();
  await expect(dockOf(homeTab).getByText(tgText)).toBeVisible();
  await expect(homeTab.getByTestId('omni-open-whatsapp')).toBeVisible();
  await record(
    'home-omnichat',
    'before',
    { whatsapp: true, telegram: true, openWhatsApp: true },
    homeTab,
  );

  const input = homeTab.getByRole('textbox', { name: 'Chat with your agent' });
  const dragToAssistant = async (text: string) => {
    const transfer = await homeTab.evaluateHandle(() => new DataTransfer());
    const row = dockOf(homeTab).locator('[draggable="true"]').filter({ hasText: text });
    await row.dispatchEvent('dragstart', { dataTransfer: transfer });
    await input.dispatchEvent('drop', { dataTransfer: transfer });
    return transfer;
  };
  const oldWhatsAppDrag = await dragToAssistant(waText);
  const oldTelegramDrag = await dragToAssistant(tgText);
  await expect(contextChip(homeTab, 'whatsapp')).toBeVisible();
  await expect(contextChip(homeTab, 'telegram')).toBeVisible();
  await record(
    'assistant-staged-context',
    'before',
    { whatsappChip: true, telegramChip: true },
    homeTab,
  );

  await dockOf(homeTab).getByText(waText).click();
  const dockDraft = dockOf(homeTab).getByRole('textbox', { name: 'Reply' });
  await dockDraft.fill('QA dock WhatsApp draft');
  await record('home-omnichat-thread', 'before', { draft: true }, homeTab);

  const crmTab = await admin.newPage();
  await crmTab.goto(`${base}/en/crm/${contactId}`);
  await crmTab.getByRole('button', { name: 'whatsapp', exact: true }).click();
  await expect(crmTab.getByText(waText)).toBeVisible();
  const crmDraft = crmTab.getByPlaceholder('Type a message…');
  await crmDraft.fill('QA CRM WhatsApp draft');
  await record(
    'crm-contact',
    'before',
    { whatsappTab: true, whatsappMessage: true, draft: true },
    crmTab,
  );

  const hygieneTab = await admin.newPage();
  const duplicatesUrl = base + '/api/crm/cleanup/duplicates';
  const duplicateGroup = async () => {
    const response = await admin.request.get(duplicatesUrl);
    assert.equal(response.status(), 200);
    const { groups } = (await response.json()) as {
      groups: Array<{
        contacts: Array<{
          id: string;
          messages: number;
          identities: Array<{ channel: string }>;
          customFields: Record<string, unknown>;
        }>;
      }>;
    };
    const group = groups.find(({ contacts }) => contacts.some(({ id }) => id === contactId));
    assert(
      group?.contacts.some(({ id }) => id === duplicateId),
      'matching contact group persists',
    );
    return group;
  };
  const readHygiene = async (enabled: boolean) => {
    await hygieneTab.getByRole('button', { name: /^Possible duplicates/, expanded: false }).click();
    await hygieneTab.getByRole('button', { name: /^Needs a name/, expanded: false }).click();
    await expect(hygieneTab.getByText(`telegram: ${tgChat}`, { exact: true })).toBeVisible();
    await expect(hygieneTab.getByText(`telegram: ${blankTg}`, { exact: true })).toBeVisible();
    for (const id of [waChat, blankWa])
      await expect(hygieneTab.getByText(`whatsapp: ${id}`, { exact: true })).toHaveCount(
        enabled ? 1 : 0,
      );
    const group = await duplicateGroup();
    const grouped = group.contacts.find(({ id }) => id === contactId);
    assert.deepEqual(
      grouped?.identities.map(({ channel }) => channel).sort(),
      enabled ? ['telegram', 'whatsapp'] : ['telegram'],
    );
    assert.equal(grouped?.customFields.telefono, independentPhone);
    assert.equal(JSON.stringify(grouped?.customFields ?? {}).includes(storedJourney), enabled);
    return grouped;
  };
  await hygieneTab.goto(base + '/en/crm/settings?tab=hygiene');
  assert.equal((await readHygiene(true))?.messages, 2);
  const hygieneGroup = hygieneTab.locator('.group').filter({ hasText: `QA contact ${marker}` });
  await hygieneGroup.getByRole('button', { name: 'Merge', exact: true }).click();
  await expect(hygieneTab.getByRole('dialog')).toBeVisible();
  await record('crm-hygiene', 'before', { duplicateAndBlank: true, mergeOpen: true }, hygieneTab);

  const commsTab = await admin.newPage();
  await commsTab.goto(base + '/en/settings?s=comms');
  await expect(commsTab.getByRole('heading', { name: 'WhatsApp', exact: true })).toBeVisible();
  await expect(commsTab.getByRole('button', { name: /QA front desk/ })).toBeVisible();
  await record(
    'settings-communications',
    'before',
    { whatsappGroup: true, account: true },
    commsTab,
  );

  const whatsappGroup = commsTab
    .locator('section')
    .filter({ has: commsTab.getByRole('heading', { name: 'WhatsApp', exact: true }) })
    .filter({ has: commsTab.getByRole('button', { name: 'Add account', exact: true }) })
    .last();
  await whatsappGroup.getByRole('button', { name: 'Add account', exact: true }).click();
  const openPairing = commsTab.getByRole('dialog', { name: 'Add account' });
  await expect(openPairing.getByRole('button', { name: 'Start QR Pairing' })).toBeVisible();
  await record('settings-communications-wizard', 'before', { pairingControl: true }, commsTab);

  const beforeApi = {
    thread: (await admin.request.get(threadRead(waChat))).status(),
    serverChannels: (
      (await (await admin.request.get(`${base}/api/servers/${gwBusiness}/channels`)).json()) as {
        channels: Array<{ type: string }>;
      }
    ).channels.filter((c) => c.type === 'whatsapp').length,
  };
  assert.equal(beforeApi.thread, 200);
  assert.equal(beforeApi.serverChannels, 1);
  await record('direct-reads', 'before', beforeApi);

  // RBAC: a staff member cannot flip the switch, and nothing reaches the gateway.
  checkpoint = 'RBAC';
  const staff = await login(person.staff, password, auth.origin);
  assert.equal((await staff.request.get(exportUrl)).status(), 403);
  const denied = await staff.request.post(base + '/api/plugins/whatsapp/toggle', {
    data: { enabled: false },
  });
  assert.equal(denied.status(), 403);
  assert.equal(counts.orgSet.length, 0);
  assert.deepEqual(await switchRow(), []);
  await record('toggle-rbac', 'before', { staffToggle: 403, gatewayCalls: 0, persisted: 'none' });
  const staffTab = await staff.newPage();
  await staffTab.goto(`${base}/en/crm/${contactId}`);
  await staffTab.getByRole('button', { name: 'whatsapp', exact: true }).click();
  await expect(staffTab.getByText(waText)).toBeVisible();
  assert.equal((await staff.request.get(`${base}/api/plugins/whatsapp-switch`)).status(), 200);
  await record('crm-member', 'before', { switchHttp: 200, whatsappMessage: true }, staffTab);

  // ---- OFF through the admin control in Settings → Plugins.
  checkpoint = 'off: admin control';
  const pluginsTab = await admin.newPage();
  await pluginsTab.goto(base + '/en/settings/plugins?plugin=whatsapp');
  const frame = pluginsTab.locator('iframe[title="Plugin: whatsapp"]');
  const frameUrl = `${gatewayOrigin.replace(/^ws/, 'http')}/plugins/whatsapp/ui/index.html`;
  await expect(frame).toHaveAttribute('src', `${frameUrl}#hostOrigin=${encodeURIComponent(base)}`);
  await expect(
    pluginsTab.frameLocator('iframe[title="Plugin: whatsapp"]').getByRole('heading', {
      name: 'QA WhatsApp settings',
    }),
  ).toBeVisible();
  await record('settings-plugins-iframe', 'before', { loadedFromOrgGateway: true }, pluginsTab);
  const toggleUrl = '/api/plugins/whatsapp/toggle';
  const rejectStaleClick = async (tab: Page) => {
    const response = tab.waitForResponse((res) => new URL(res.url()).pathname === toggleUrl);
    // Click without bringing the stale tab into focus, which intentionally revalidates it.
    await tab
      .getByRole('switch', { name: 'Disable WhatsApp' })
      .evaluate((button: HTMLElement) => button.click());
    const rejected = await response;
    assert.equal(rejected.status(), 409);
    assert.equal((await rejected.json()).code, 'switch_scope_changed');
    assert.deepEqual(await switchRow(), []);
    assert.deepEqual(counts.orgSet, []);
    return rejected.request().postDataJSON() as { enabled: boolean; target: { orgId: string } };
  };
  const staleChannelTab = await admin.newPage();
  await staleChannelTab.goto(base + '/en/settings/plugins?plugin=whatsapp');
  await expect(
    staleChannelTab.frameLocator('iframe[title="Plugin: whatsapp"]').getByRole('heading'),
  ).toBeVisible();
  await admin.addCookies([{ name: 'minion-build-channel', value: 'dev', url: base }]);
  const renderedBusinessIntent = await rejectStaleClick(staleChannelTab);
  await record(
    'settings-stale-channel',
    'before',
    { status: 409, writes: 0, gatewayCalls: 0 },
    staleChannelTab,
  );
  await staleChannelTab.close();
  await admin.addCookies([{ name: 'minion-build-channel', value: 'prd', url: base }]);
  const staleLeaseTab = await admin.newPage();
  await staleLeaseTab.goto(base + '/en/settings/plugins?plugin=whatsapp');
  await expect(
    staleLeaseTab.frameLocator('iframe[title="Plugin: whatsapp"]').getByRole('heading'),
  ).toBeVisible();
  const moveLease = (gateway: string) =>
    sql!.unsafe(
      "update gateway_lease set gateway_id = $1, acquired_at = clock_timestamp() where org_id = $2 and channel = 'prd'",
      [gateway, ORG_BUSINESS],
    );
  await moveLease(gwReplacement);
  await rejectStaleClick(staleLeaseTab);
  await record(
    'settings-stale-lease',
    'before',
    { status: 409, writes: 0, gatewayCalls: 0 },
    staleLeaseTab,
  );
  await staleLeaseTab.close();
  await moveLease(gwBusiness);
  await pluginsTab.reload();
  await record('settings-stale-toggle', 'before', {
    channel: 409,
    lease: 409,
    writes: 0,
    gatewayCalls: 0,
  });

  const control = pluginsTab.getByRole('switch', { name: 'Disable WhatsApp' });
  checkpoint = 'before: held assistant preparation';
  const heldWhatsApp = await prepareAssistantTurn(admin, 'whatsapp', waText);
  const heldTelegram = await prepareAssistantTurn(admin, 'telegram', tgText);
  await record('assistant-held-preparation', 'before', { whatsappHeld: true, telegramHeld: true });
  checkpoint = 'off: admin control';
  await control.click();
  await expect(pluginsTab.getByRole('switch', { name: 'Enable WhatsApp' })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await expect.poll(switchRow).toEqual([{ disabled: true }]);
  await expect(frame).toHaveCount(0);
  assert.deepEqual(counts.orgSet, [{ orgId: ORG_BUSINESS, enabled: false }]);
  await record(
    'settings-plugins-toggle',
    'off',
    { persisted: 'disabled', gatewayOrgSet: 'enabled=false', settingsIframe: 0, sameTab: true },
    pluginsTab,
  );

  checkpoint = 'off: held assistant preparation';
  await returnTo(heldWhatsApp);
  await expect(contextChip(heldWhatsApp, 'whatsapp')).toHaveCount(0);
  await heldWhatsApp.evaluate(() => (window as HeldRouteWindow).qaHeldRoute?.release());
  await expect(
    heldWhatsApp.getByRole('button', { name: 'Stop generating', exact: true }),
  ).toHaveCount(0);
  assert.deepEqual(counts.chat, []);

  await returnTo(heldTelegram);
  await expect(dockOf(heldTelegram).getByText(waText)).toHaveCount(0);
  await heldTelegram.evaluate(() => (window as HeldRouteWindow).qaHeldRoute?.release());
  await expect.poll(() => counts.chat.length).toBe(1);
  assert(counts.chat[0]?.includes(tgText) && !counts.chat[0]?.includes(waText));
  await record(
    'assistant-held-preparation',
    'off',
    { whatsappSends: 0, telegramSends: 1 },
    heldTelegram,
  );
  await heldWhatsApp.close();
  await heldTelegram.close();

  const dashboardOff = await activeCount();
  assert(
    dashboardOff < dashboardOn,
    'WhatsApp-only activity is removed from the warm dashboard cohort',
  );
  await journeyDetail(false);
  await record(
    'crm-dashboard',
    'off',
    { activeBefore: dashboardOn, activeWhileOff: dashboardOff },
    dashboardTab,
  );

  checkpoint = 'off: already-open tabs';
  await returnTo(waTab);
  await expect(waTab.getByText('Error 404')).toBeVisible();
  await expect(waTab.getByRole('textbox', { name: 'Message' })).toHaveCount(0);
  await expect(waTab.getByText(waText)).toHaveCount(0);
  await record('whatsapp-page', 'off-open-tab', { error: 404, composer: 0, chat: 0 }, waTab);

  await returnTo(homeTab);
  await expect(dockOf(homeTab).getByText(waText)).toHaveCount(0);
  await expect(dockOf(homeTab).getByText(tgText)).toBeVisible();
  await expect(homeTab.getByTestId('omni-open-whatsapp')).toHaveCount(0);
  await expect(dockDraft).toHaveCount(0);
  await record(
    'home-omnichat',
    'off-open-tab',
    { whatsapp: 0, telegram: true, openWhatsApp: 0, reply: 0 },
    homeTab,
  );

  await expect(contextChip(homeTab, 'whatsapp')).toHaveCount(0);
  await expect(contextChip(homeTab, 'telegram')).toBeVisible();
  await input.dispatchEvent('drop', { dataTransfer: oldWhatsAppDrag });
  await expect(contextChip(homeTab, 'whatsapp')).toHaveCount(0);
  await oldWhatsAppDrag.dispose();
  await oldTelegramDrag.dispose();
  await record(
    'assistant-staged-context',
    'off',
    { whatsappPurged: true, staleDropRefused: true, telegramPreserved: true },
    homeTab,
  );

  await returnTo(hygieneTab);
  await expect(hygieneTab.getByRole('dialog')).toHaveCount(0);
  assert.equal((await readHygiene(false))?.messages, 1);
  await record(
    'crm-hygiene',
    'off',
    { whatsappIdentities: 0, telegramIdentities: 2, mergeClosed: true, contactMessages: 1 },
    hygieneTab,
  );

  omitWhatsAppManifest = true;
  const retainedTab = await admin.newPage();
  await retainedTab.goto(base + '/en/settings/plugins?plugin=whatsapp');
  await expect(retainedTab.getByRole('switch', { name: 'Enable WhatsApp' })).toBeVisible();
  await expect(retainedTab.locator('iframe[title="Plugin: whatsapp"]')).toHaveCount(0);
  await record(
    'settings-retained-enable',
    'off',
    { omittedManifest: true, enable: true, iframe: 0 },
    retainedTab,
  );
  omitWhatsAppManifest = false;

  // Late events while Off: one WhatsApp and one Telegram message arrive through the real
  // ingest route. The Off browser must get no WhatsApp data, live or after a reload.
  checkpoint = 'off: late events';
  const lateWa = `QA late WhatsApp ${marker}`;
  const lateTg = `QA late Telegram ${marker}`;
  const framesBefore = realtimeFrames.length;
  const lateWhatsAppAt = Math.floor(Date.now() / 1000) * 1000 - 20_000;
  const lateTelegramAt = lateWhatsAppAt - 20_000;
  await ingest(gwBusiness, [
    row('wa-late', 'whatsapp', waAccount, waChat, lateWa, lateWhatsAppAt),
    row('tg-late', 'telegram', 'qa-bot', tgChat, lateTg, lateTelegramAt),
  ]);
  const liveTelegram = await dockOf(homeTab)
    .getByText(lateTg)
    .waitFor({ timeout: 15_000 })
    .then(
      () => true,
      () => false,
    );
  await expect(dockOf(homeTab).getByText(lateWa)).toHaveCount(0);
  // Keep the original composer mounted so On can prove the purged chip stays gone.
  const reloadTab = await admin.newPage();
  await reloadTab.goto(base + '/en/home');
  await reloadTab.reload();
  await expect(dockOf(reloadTab).getByText(lateTg)).toBeVisible();
  await expect(dockOf(reloadTab).getByText(lateWa)).toHaveCount(0);
  await expect(dockOf(reloadTab).getByText(waText)).toHaveCount(0);
  const waMarks = [waChat.replace('+', ''), waAccount, waText, lateWa, 'whatsapp'];
  const leaked = realtimeFrames.filter((f) => waMarks.some((mark) => f.includes(mark)));
  assert.equal(leaked.length, 0, 'no Realtime frame carries WhatsApp data');
  const committed = new Set<string>();
  for (const frame of realtimeFrames.slice(framesBefore)) {
    try {
      const inner = (JSON.parse(frame) as { payload?: { event?: string; payload?: unknown } })
        .payload;
      if (inner?.event === 'message.committed') committed.add(JSON.stringify(inner.payload));
    } catch {
      // Non-JSON frames (heartbeats on some transports) carry no message data.
    }
  }
  await record(
    'late-events',
    'off',
    {
      realtimeFramesSeen: realtimeFrames.length,
      messageCommittedPayloads: [...committed],
      whatsappDataInFrames: 0,
      telegramShownLive: liveTelegram,
      telegramAfterReload: true,
      whatsappLateShown: 0,
    },
    reloadTab,
  );
  await reloadTab.close();

  await returnTo(crmTab);
  await expect(crmTab.getByRole('button', { name: 'whatsapp', exact: true })).toHaveCount(0);
  await expect(crmTab.getByText(waText)).toHaveCount(0);
  await expect(crmTab.getByText(tgText)).toBeVisible();
  if (await crmDraft.count()) await expect(crmDraft).toHaveValue('');
  await record(
    'crm-contact',
    'off-open-tab',
    { whatsappTab: 0, whatsappMessage: 0, telegram: true, oldDraft: false },
    crmTab,
  );

  await returnTo(staffTab);
  await expect(staffTab.getByRole('button', { name: 'whatsapp', exact: true })).toHaveCount(0);
  await expect(staffTab.getByText(waText)).toHaveCount(0);
  await expect(staffTab.getByText(tgText)).toBeVisible();
  await record('crm-member', 'off-open-tab', { whatsapp: 0, telegram: true }, staffTab);
  await staff.close();

  await returnTo(commsTab);
  await expect(commsTab.getByRole('heading', { name: 'WhatsApp', exact: true })).toHaveCount(0);
  await expect(openPairing).toHaveCount(0);
  assert.equal(counts.pair, 0);
  await expect(commsTab.getByText('QA front desk')).toHaveCount(0);
  await expect(commsTab.getByRole('button', { name: /QA bot/ })).toBeVisible();
  await record(
    'settings-communications',
    'off-open-tab',
    { whatsappGroup: 0, telegram: true, pairingDialog: 0, pairingCalls: 0 },
    commsTab,
  );

  checkpoint = 'off: direct URLs and reads';
  const direct = await admin.newPage();
  for (const [surface, path] of [
    ['whatsapp-page', '/en/channels/whatsapp'],
    ['whatsapp-diagnostics', '/en/channels/whatsapp/diagnostics'],
    ['generic-whatsapp-control-center', '/en/plugins/whatsapp'],
    ['whatsapp-session-debug', '/en/sessions/agent:qa:whatsapp:direct:qa/debug'],
  ] as const) {
    await direct.goto(base + path);
    await expect(direct.getByText('Error 404')).toBeVisible();
    await record(surface, 'off-direct-url', { error: 404 }, direct);
  }
  const telegramSession = 'agent:qa:telegram:direct:qa';
  const telegramDebug = await direct.goto(base + `/en/sessions/${telegramSession}/debug`);
  assert.equal(telegramDebug?.status(), 200);
  await expect(direct.getByRole('heading', { name: 'Stepped build debug' })).toBeVisible();
  await expect(direct.getByText(telegramSession, { exact: true })).toBeVisible();
  await expect(direct.getByRole('switch', { name: 'Stepped build' })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  assert.equal(
    (await admin.request.get(base + '/en/plugins/telegram', { maxRedirects: 0 })).status(),
    200,
  );
  await record(
    'sibling-routes',
    'off',
    { telegramDebug: 200, telegramSteppedBuild: 'unchecked', telegramControlCenter: 200 },
    direct,
  );
  const offApi = {
    thread: (await admin.request.get(threadRead(waChat))).status(),
    telegramThread: (await admin.request.get(threadRead(tgChat, 'telegram'))).status(),
    dockList: (
      (await (await admin.request.get(base + '/api/messages?view=conversations')).json()) as {
        conversations: Array<{ channel: string }>;
      }
    ).conversations.map((c) => c.channel),
    serverChannels: (
      (await (await admin.request.get(`${base}/api/servers/${gwBusiness}/channels`)).json()) as {
        channels: Array<{ type: string }>;
      }
    ).channels.map((c) => c.type),
    send: (
      await admin.request.post(base + '/api/messages/send', {
        data: { channel: 'whatsapp', chatId: waChat, text: 'QA never sent' },
      })
    ).status(),
    switch: await (await admin.request.get(base + '/api/plugins/whatsapp-switch')).json(),
  };
  assert.equal(offApi.thread, 404);
  assert.equal(offApi.telegramThread, 200);
  assert(!offApi.dockList.includes('whatsapp') && offApi.dockList.includes('telegram'));
  assert(!offApi.serverChannels.includes('whatsapp') && offApi.serverChannels.includes('telegram'));
  assert.equal(offApi.send, 404);
  assert.deepEqual(offApi.switch, { enabled: false });
  const contact = await admin.request.get(`${base}/api/crm/contacts/${contactId}`);
  assert.equal(contact.status(), 200);
  const contactPayload = await contact.text();
  assert(!contactPayload.includes(waText) && contactPayload.includes(tgText));
  assert(!contactPayload.includes(waChat));
  const stats = JSON.parse(contactPayload).stats;
  assert.deepEqual(
    [Number(stats.message_count), Number(stats.inbound_count), Number(stats.channels_used)],
    [2, 2, 1],
  );
  const roster = await admin.request.get(`${base}/api/crm/contacts?search=${marker}`);
  assert.equal(roster.status(), 200);
  const rosterPayload = (await roster.json()) as {
    contacts: Array<{
      contact_id: string;
      total_msgs: number;
      inbound_msgs: number;
      channels_used: number;
      channels: string[];
      identities: Array<{ channel: string }>;
      custom_fields: Record<string, unknown>;
    }>;
  };
  const rosterContact = rosterPayload.contacts.find((row) => row.contact_id === contactId);
  assert(rosterContact, 'synthetic contact stays on the roster');
  assert.deepEqual(rosterContact.channels, ['telegram']);
  assert.deepEqual(
    [rosterContact.total_msgs, rosterContact.inbound_msgs, rosterContact.channels_used],
    [2, 2, 1],
  );
  assert(rosterContact.identities.every(({ channel }) => channel !== 'whatsapp'));
  assert.equal(rosterContact.custom_fields.telefono, independentPhone);
  assert(!('_journey' in rosterContact.custom_fields));

  const scope = await admin.request.get(`${base}/api/crm/accounts`);
  assert.equal(scope.status(), 200);
  const scopePayload = (await scope.json()) as {
    scope: { added: Array<{ channel: string }>; available: Array<{ channel: string }> };
  };
  assert(
    [...scopePayload.scope.added, ...scopePayload.scope.available].every(
      ({ channel }) => channel !== 'whatsapp',
    ),
  );
  const blockedScopeWrite = await admin.request.post(`${base}/api/crm/accounts`, {
    data: { channel: 'whatsapp', accountId: waAccount },
  });
  assert.equal(blockedScopeWrite.status(), 404);
  await record('crm-api', 'off', {
    contact: 200,
    whatsappTimeline: 0,
    whatsappAccounts: 0,
    whatsappRosterBadges: 0,
    create: 404,
    storedJourneyExposed: false,
    independentPhonePreserved: true,
  });

  await record('direct-reads', 'off', offApi);

  checkpoint = 'off: Customers export';
  await checkExport('off', lateTelegramAt, 2);
  assert.equal((await admin.request.get(`${exportUrl}&columns=meta:_journey`)).status(), 400);
  const scoped = await login(person.scopedExporter, password, auth.origin);
  const scopedResponse = await scoped.request.get(
    `${exportUrl}&columns=${exportColumns},meta:_journey`,
  );
  assert.equal(scopedResponse.status(), 200);
  const scopedCsv = await scopedResponse.text();
  assert(scopedCsv.includes(ordinaryJourney) && scopedCsv.includes('•••••••0190'));
  assert(!scopedCsv.includes(deniedExportRow) && !scopedCsv.includes(independentPhone));
  assert(!scopedCsv.includes('_journey') && !scopedCsv.includes(storedJourney));
  await record('customers-export-rbac', 'off', {
    staffDenied: true,
    ownerScope: true,
    maskedPhone: true,
  });
  await scoped.close();

  checkpoint = 'off: second organisation';
  const other = await login(person.otherOrgOwner, password, auth.origin);
  assert.equal(
    (
      await other.request.post(base + '/api/active-org', { data: { orgId: ORG_PERSONAL } })
    ).status(),
    200,
  );
  const otherToggle = await other.request.post(base + toggleUrl, { data: renderedBusinessIntent });
  assert.equal(otherToggle.status(), 409);
  await record('settings-stale-tenant', 'off', { tenant: 409 });
  const otherApi = {
    switch: await (await other.request.get(base + '/api/plugins/whatsapp-switch')).json(),
    thread: (await other.request.get(threadRead(otherChat))).status(),
  };
  assert.deepEqual(otherApi.switch, { enabled: true });
  assert.equal(otherApi.thread, 200);
  const otherPage = await other.newPage();
  await otherPage.goto(base + '/en/channels/whatsapp');
  await expect(otherPage.getByText(otherOrgText)).toBeVisible();
  await record('second-organisation', 'off', otherApi, otherPage);
  await other.close();

  // ---- ON through the retained control: history and pairing come back.
  checkpoint = 'on: admin control';
  omitWhatsAppManifest = true;
  await retainedTab.bringToFront();
  const enableReply = retainedTab.waitForResponse(
    (res) => new URL(res.url()).pathname === toggleUrl,
  );
  await retainedTab.getByRole('switch', { name: 'Enable WhatsApp' }).click();
  assert.equal((await enableReply).status(), 200);
  await expect.poll(async () => (await switchRow()).filter((row) => row.disabled).length).toBe(0);
  assert.deepEqual(counts.orgSet.at(-1), { orgId: ORG_BUSINESS, enabled: true });
  omitWhatsAppManifest = false;
  await retainedTab.reload();
  await expect(retainedTab.getByRole('switch', { name: 'Disable WhatsApp' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(
    retainedTab.frameLocator('iframe[title="Plugin: whatsapp"]').getByRole('heading', {
      name: 'QA WhatsApp settings',
    }),
  ).toBeVisible();
  await record(
    'settings-plugins-toggle',
    'on',
    { persisted: 'enabled', gatewayOrgSet: 'enabled=true', fromRetainedRow: true },
    retainedTab,
  );

  checkpoint = 'on: open tabs, history and pairing';
  await journeyDetail(true);
  assert.equal(await activeCount(), dashboardOn);
  await record(
    'crm-dashboard',
    'on',
    { activeAfter: dashboardOn, storedJourneyRestored: true },
    dashboardTab,
  );
  await returnTo(hygieneTab);
  const recovered = await readHygiene(true);
  assert.equal(recovered?.messages, 4);
  await record('crm-hygiene', 'on', { identitiesRestored: true, contactMessages: 4 }, hygieneTab);
  await expect(contextChip(homeTab, 'whatsapp')).toHaveCount(0);
  await expect(contextChip(homeTab, 'telegram')).toBeVisible();

  await returnTo(waTab);
  await expect(waTab.getByRole('link').filter({ hasText: lateWa })).toBeVisible();
  await record('whatsapp-page', 'on-open-tab', { recoveredWithoutNavigation: true }, waTab);
  // The chat row now previews the message that arrived while Off; both messages are kept.
  await waTab.getByRole('link').filter({ hasText: lateWa }).click();
  await expect(waTab.getByTestId('wa-bubble').filter({ hasText: waText })).toBeVisible();
  await expect(waTab.getByTestId('wa-bubble').filter({ hasText: lateWa })).toBeVisible();
  await expect(waTab.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await record(
    'whatsapp-page',
    'on',
    { history: true, messageReceivedWhileOff: true, composer: true },
    waTab,
  );

  await returnTo(homeTab);
  await expect(dockOf(homeTab).getByText(lateWa)).toBeVisible();
  await expect(homeTab.getByTestId('omni-open-whatsapp')).toBeVisible();
  await record('home-omnichat', 'on', { whatsapp: true, openWhatsApp: true }, homeTab);

  await returnTo(crmTab);
  await crmTab.getByRole('button', { name: 'whatsapp', exact: true }).click();
  await expect(crmTab.getByText(waText)).toBeVisible();
  await expect(crmTab.getByText(lateWa)).toBeVisible();
  await record('crm-contact', 'on', { whatsappTab: true, whatsappMessage: true }, crmTab);

  await returnTo(commsTab);
  const group = commsTab
    .locator('section')
    .filter({ has: commsTab.getByRole('heading', { name: 'WhatsApp', exact: true }) })
    .filter({ has: commsTab.getByRole('button', { name: 'Add account', exact: true }) })
    .last();
  await group.getByRole('button', { name: 'Add account', exact: true }).click();
  const dialog = commsTab.getByRole('dialog', { name: 'Add account' });
  await dialog.getByRole('button', { name: 'Start QR Pairing' }).click();
  await expect(dialog.getByText('QA pairing reached the gateway')).toBeVisible();
  assert.equal(counts.pair, 1);
  await record(
    'settings-communications',
    'on',
    { whatsappGroup: true, pairingReachedGateway: 1 },
    commsTab,
  );
  await commsTab.keyboard.press('Escape');

  assert.equal((await admin.request.get(threadRead(waChat))).status(), 200);
  checkpoint = 'on: Customers export';
  await checkExport('on', lateWhatsAppAt, 4);
  await exportTab.close();
  assert.equal(errors.length, 0, errors[0]?.message);
  evidence.qualified = true;
} catch (error) {
  let details = error instanceof Error ? error.message : 'Unknown QA failure';
  for (const value of secrets) if (value) details = details.split(value).join('[redacted]');
  await record('failed', checkpoint.replace(/\W+/g, '-'), { reason: details.slice(0, 2200) });
  throw new Error(checkpoint + ': ' + details.slice(0, 2200));
} finally {
  try {
    await browser?.close();
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    server.close();
    if (sql && fixturesWritten) {
      await sql`
        update permission_rules set can_export = false
        where org_id = ${ORG_BUSINESS} and role_key = 'custom-qa-access' and module = 'crm'
      `;
      await sql.unsafe('delete from messages where client_id like $1', [clientPrefix + '%']);
      await sql.unsafe('delete from crm_contact_identities where contact_id = any($1::uuid[])', [
        fixtureContacts,
      ]);
      await sql.unsafe('delete from crm_contacts where id = any($1::uuid[])', [fixtureContacts]);
      await sql.unsafe('delete from channels where gateway_id = any($1::uuid[])', [gatewayIds]);
      await sql.unsafe('delete from gateway where id = any($1::uuid[])', [gatewayIds]);
    }
  } catch {
    evidence.qualified = false;
    await record('cleanup-failed', 'cleanup', { scope: 'owned disposable rows and transport' });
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
