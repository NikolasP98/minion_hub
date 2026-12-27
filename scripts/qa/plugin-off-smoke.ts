#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chromium,
  expect as browserExpect,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import postgres from 'postgres';
import { sealSecret } from '@minion-stack/db/crypto';
import { validateQaDatabaseUrl } from './qa-database-guard';
import { OUTBOUND_SERVICE_ENV_KEYS } from './backend';
import { parseEnvFile } from './snapshot-env';
import { gatewayRowId, legacyServerIdFor } from './gateway-bootstrap';
import { matrixUuid, personaEmail } from './seed/ids';
import { ORG_BUSINESS } from './seed/tenancy';
import {
  PLUGINS_OFF_ORG,
  PLUGIN_PROOF_PERSONAS,
  pluginProofAccount,
  pluginProofChat,
  pluginProofId,
  PLUGIN_PROOF_CONVERSATIONS,
} from './seed/plugin-off-ids';
import {
  checkPluginOffEvidence,
  decodePageBranches,
  decodePageRecords,
  validatePageCells,
  type Observation,
} from './plugin-off-proof';
import { startPluginProofTransport } from './plugin-off-transport';
import { startPluginProofWorkforce } from './plugin-off-workforce';
import { idlePluginProofFinance } from './plugin-off-finance';
import { qualifySendMatrix } from './plugin-off-send-matrix';
import { scanWhatsAppOff } from './plugin-off-visible-labels';

// The QA command is run with Bun. Playwright's Node HTTP cookie parser needs
// the Node request implementation to preserve the resolved response URL.
if (process.versions.bun) {
  const run = spawnSync(
    'bunx',
    ['--package', 'tsx@4.21.0', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  process.exit(run.status ?? 1);
}

const base = 'http://127.0.0.1:5199';
const out = process.env.PLUGIN_OFF_PROOF_OUTPUT ?? 'test-results/plugin-off-w0';
const expect = browserExpect.configure({ timeout: 20_000 });
const receipts: Array<{ check: string; detail?: unknown }> = [];
const pagePersonas = process.env.PLUGIN_OFF_PROOF_PERSONAS?.split(',');
const record = (check: string, detail?: unknown) => {
  receipts.push({ check, detail });
  process.stdout.write(`PASS ${check}\n`);
};

const tenants = [
  { orgId: ORG_BUSINESS, side: 'on', token: randomBytes(32).toString('base64url') },
  { orgId: PLUGINS_OFF_ORG, side: 'off', token: randomBytes(32).toString('base64url') },
] as const;
type Tenant = (typeof tenants)[number];
const gatewayId = (tenant: Tenant) => gatewayRowId(tenant.orgId);
const contactPath = (tenant: Tenant) => `/crm/${matrixUuid(pluginProofId(tenant.side, 'contact'))}`;
const direct = ['/plugins/whatsapp', '/channels/whatsapp', '/channels/whatsapp/diagnostics'];
const dockName = 'Recent conversations across channels';

async function screenshot(page: Page, name: string) {
  await page.screenshot({
    path: join(out, `${name}.png`),
    animations: 'disabled',
    timeout: 20_000,
  });
}

function witnessRealtime(page: Page) {
  const statuses: string[] = [];
  const hints: number[] = [];
  const inventoryRequests: number[] = [];
  let documents = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/plugins/ui-list')
      inventoryRequests.push(performance.now());
    if (request.isNavigationRequest() && request.resourceType() === 'document') documents++;
  });
  page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.startsWith('/realtime/')) return;
    const pendingJoins = new Set<string>();
    socket.on('framesent', ({ payload }) => {
      try {
        const frame = JSON.parse(payload.toString());
        if (
          Array.isArray(frame) &&
          frame[2]?.includes(':crm-messages:v1:') &&
          frame[3] === 'phx_join'
        ) {
          pendingJoins.add(frame[1]);
        } else if (frame.topic?.includes(':crm-messages:v1:') && frame.event === 'phx_join') {
          pendingJoins.add(frame.ref);
        }
      } catch {
        /* Control frames may use binary encoding. */
      }
    });
    socket.on('framereceived', ({ payload }) => {
      const raw = payload.toString();
      if (raw.includes('plugins.changed')) hints.push(performance.now());
      try {
        const frame = JSON.parse(raw);
        const [reference, event, body] = Array.isArray(frame)
          ? [frame[1], frame[3], frame[4]]
          : [frame.ref, frame.event, frame.payload];
        if (event === 'phx_reply' && pendingJoins.delete(reference)) {
          statuses.push(body?.status === 'ok' ? 'subscribed' : 'refused');
        }
      } catch {
        /* Control frames may use binary encoding. */
      }
    });
  });
  return {
    statuses,
    hints,
    inventoryRequests,
    get documents() {
      return documents;
    },
  };
}

async function waitForHub(child: ChildProcess) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error('Local QA Vite process exited');
    if (
      await fetch(base + '/login').then(
        (response) => response.ok,
        () => false,
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error('Local QA Hub did not start');
}

async function startBrowserDenyProxy(allowedOrigins: string[]) {
  const server = createServer((_request, response) => response.writeHead(403).end());
  server.on('connect', (_request, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address !== 'string', 'Local browser deny proxy address');
  return {
    args: [
      '--proxy-server=http://127.0.0.1:' + address.port,
      '--proxy-bypass-list=' +
        ['<-loopback>', ...allowedOrigins.map((origin) => new URL(origin).host)].join(';'),
    ],
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function main() {
  const selectedMatrix = process.argv[2] ?? 'all';
  assert(
    ['all', 'send', 'pages', 'compare'].includes(selectedMatrix),
    'Select the send or pages matrix, or run both',
  );
  assert(
    !pagePersonas || selectedMatrix === 'pages' || selectedMatrix === 'compare',
    'Persona selection is for the page inventory',
  );
  const sourceReceipt = () => {
    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
    return {
      head: git('rev-parse', 'HEAD'),
      indexTree: git('write-tree'),
      unstaged: git('ls-files', '--modified', '--others', '--exclude-standard') !== '',
      dirty: git('status', '--porcelain') !== '',
    };
  };
  const sourceAtStart = sourceReceipt();
  const env = parseEnvFile(await readFile('.env.qa', 'utf8'));
  const personas = parseEnvFile(await readFile('.env.qa.local', 'utf8'));
  const dbUrl = validateQaDatabaseUrl(env.SUPABASE_DB_URL);
  const authOrigin = new URL(env.PUBLIC_SUPABASE_URL).origin;
  assert.equal(authOrigin, 'http://127.0.0.1:54421', 'Only the local QA auth stack is allowed');
  assert.equal(
    env.TURSO_DB_URL,
    'file:./data/qa/minion_hub.db',
    'Only the local QA ledger is allowed',
  );
  assert(
    await fetch(base + '/login').then(
      () => false,
      () => true,
    ),
    'QA Hub port is already occupied',
  );
  process.env.ENCRYPTION_KEY = env.ENCRYPTION_KEY;
  // A reused directory would overwrite an earlier run's receipts.
  await mkdir(dirname(out), { recursive: true });
  await mkdir(out, { mode: 0o700 });
  const routeReceipt = join(out, 'route-inventory.jsonl');
  if (selectedMatrix !== 'send') await writeFile(routeReceipt, '');
  const sql = postgres(dbUrl.href, { max: 1, prepare: false });
  const transport = await startPluginProofTransport([...tenants]);
  const workforce = await startPluginProofWorkforce(tenants.map(({ orgId }) => orgId));
  const switches: Array<{ context: BrowserContext; tenant: Tenant }> = [];
  const wsOrigin = transport.origin.replace(/^http/, 'ws');
  const priorRows: Array<{
    id: string;
    url: string;
    token_ciphertext: string | null;
    token_iv: string | null;
  }> = [];
  const priorLinks: Array<{ id: string; orgId: string }> = [];
  const platformPersona = 'tenancy.user.platform-admin';
  const platformMemberships: Array<{ profileId: string; orgId: string }> = [];
  const platformLinks: Array<{ profileId: string; gatewayId: string }> = [];
  const insertedChannels: Array<{ id: string; orgId: string }> = [];
  const actorIds = new Map<BrowserContext, string>();
  const contexts: BrowserContext[] = [];
  let child: ChildProcess | undefined;
  let stoppingApp = false;
  let appExit:
    | { code: number | null; signal: NodeJS.Signals | null; expected: boolean; stage: string }
    | undefined;
  let catalogScratch: string | undefined;
  let finance: Awaited<ReturnType<typeof idlePluginProofFinance>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let browserDenyProxy: Awaited<ReturnType<typeof startBrowserDenyProxy>> | undefined;
  let witness: Page | undefined;
  let focusedChecksPassed = false;
  let matricesPassed = false;
  let stage = 'synthetic gateway registration';
  let comparisonCells: Array<{ persona: string; path: string }> | undefined;
  const lateId = randomUUID();
  const sendId = randomUUID();
  const cleanup = async (name: string, operation: () => Promise<unknown>) => {
    try {
      await operation();
    } catch (error) {
      const status = (error as { code?: unknown } | null)?.code;
      const code = typeof status === 'string' && /^[A-Z0-9_]+$/.test(status) ? ` (${status})` : '';
      process.stderr.write(`Synthetic QA cleanup failed for ${name}${code}\n`);
      process.exitCode = 1;
    }
  };

  async function togglePlugin(
    context: BrowserContext,
    tenant: Tenant,
    plugin: string,
    enabled: boolean,
  ) {
    const response = await context.request.post(base + `/api/plugins/${plugin}/toggle`, {
      data: { enabled, gatewayId: gatewayId(tenant), buildChannel: 'dev' },
    });
    assert.equal(
      response.status(),
      200,
      `Real ${tenant.side} ${plugin} toggle returned ${response.status()}`,
    );
    assert.equal((await response.json()).ok, true);
  }
  const setWhatsApp = (context: BrowserContext, tenant: Tenant, enabled: boolean) =>
    togglePlugin(context, tenant, 'whatsapp', enabled);

  try {
    // Keep restoration inputs outside the final proof receipt: an interrupted driver
    // cannot reach finally. This file contains sealed QA tokens and must stay private.
    const orgIds = tenants.map(({ orgId }) => orgId);
    const fixtureOrgs = await sql`select id, name from organizations
      where id::text = any(${orgIds}::text[]) order by id`;
    assert.equal(fixtureOrgs.length, 2, 'Two isolated fixture organizations');
    assert(
      fixtureOrgs.every((org) => org.name.startsWith('QA ')),
      'Synthetic organizations only',
    );
    const snapshot = {
      at: new Date().toISOString(),
      sourceAtStart,
      temporaryGatewayOrigin: wsOrigin,
      orgIds,
      gatewayIds: tenants.map(gatewayId),
      inboundMessageId: lateId,
      gateways: await sql`select to_jsonb(g) as row from gateway g
        where org_id::text = any(${orgIds}::text[]) order by id`,
      channels: await sql`select to_jsonb(c) as row from channels c
        where tenant_id::text = any(${orgIds}::text[]) order by id`,
      gatewayLinks: await sql`select to_jsonb(u) as row from user_gateway u
        join gateway g on g.id = u.gateway_id
        where g.org_id::text = any(${orgIds}::text[]) order by u.profile_id, u.gateway_id`,
      memberships: await sql`select to_jsonb(m) as row from organization_members m
        where organization_id::text = any(${orgIds}::text[]) order by profile_id, organization_id`,
      switches: await sql`select to_jsonb(p) as row from plugin_org_disabled p
        where org_id::text = any(${orgIds}::text[]) order by org_id, gateway_id, plugin_id`,
      finance: await sql`select to_jsonb(j) as row from fin_sync_jobs j
        where id = ${matrixUuid('fin.sync.stuck-running')} and org_id = ${ORG_BUSINESS}`,
      messageIds: await sql`select id from messages
        where org_id::text = any(${orgIds}::text[]) order by id`,
    };
    const rollback = await open(join(out, 'fixture-rollback.private.json'), 'wx', 0o600);
    try {
      await rollback.writeFile(JSON.stringify(snapshot, null, 2) + '\n');
      await rollback.sync();
    } finally {
      await rollback.close();
    }
    await writeFile(
      join(out, 'source-at-start.json'),
      JSON.stringify(sourceAtStart, null, 2) + '\n',
    );
    if (selectedMatrix !== 'send') finance = await idlePluginProofFinance(sql);
    for (const tenant of tenants) {
      const id = gatewayId(tenant);
      const serverId = legacyServerIdFor(tenant.orgId, tenant.side === 'on');
      const [row] = await sql<typeof priorRows>`select id, url, token_ciphertext, token_iv
        from gateway where id = ${id} and org_id = ${tenant.orgId} and channel = 'dev'`;
      const prefix = `QA-${tenant.side.toUpperCase()}`;
      const sealed = sealSecret(tenant.token);
      await sql`insert into gateway (id, legacy_server_id, org_id, name, url, token_ciphertext, token_iv, auth_mode, channel)
        values (${id}, ${serverId}, ${tenant.orgId}, ${prefix + ' proof gateway'}, ${wsOrigin},
          ${sealed.ciphertext}, ${sealed.iv}, 'token', 'dev')
        on conflict (id) do update set url = excluded.url, token_ciphertext = excluded.token_ciphertext,
          token_iv = excluded.token_iv where gateway.org_id = excluded.org_id and gateway.channel = 'dev'`;
      if (row) priorRows.push(row);
      else priorLinks.push({ id, orgId: tenant.orgId });
      await sql`insert into user_gateway (profile_id, gateway_id, is_default)
        select profile_id, ${id}, true from organization_members where organization_id = ${tenant.orgId}
        on conflict (profile_id, gateway_id) do nothing`;
      for (const channel of ['whatsapp', 'telegram'] as const) {
        const account = pluginProofAccount(tenant.side, channel);
        const [created] = await sql<{ id: string }[]>`insert into channels
          (id, tenant_id, gateway_id, type, label, status, account_id)
          values (${account}, ${tenant.orgId}, ${id}, ${channel}, ${prefix + ' channel'}, 'active', ${account})
          on conflict (id) do nothing returning id`;
        if (created) insertedChannels.push({ id: created.id, orgId: tenant.orgId });
      }
    }
    if (selectedMatrix !== 'send') {
      const [platform] = await sql<{ id: string }[]>`
        select id from profiles where email = ${personaEmail(platformPersona)} and role = 'admin'
      `;
      assert(platform, 'Seeded synthetic platform administrator');
      for (const tenant of tenants) {
        const devGateway = gatewayId(tenant);
        const prdGateway = matrixUuid(pluginProofId(tenant.side, 'prd-catalog-gateway'));
        const [member] = await sql`
          insert into organization_members (profile_id, organization_id, role)
          values (${platform.id}, ${tenant.orgId}, 'owner')
          on conflict (organization_id, profile_id) do nothing returning profile_id
        `;
        if (member) platformMemberships.push({ profileId: platform.id, orgId: tenant.orgId });
        const [link] = await sql`
          insert into user_gateway (profile_id, gateway_id, is_default)
          values (${platform.id}, ${devGateway}, true)
          on conflict (profile_id, gateway_id) do nothing returning profile_id
        `;
        if (link) platformLinks.push({ profileId: platform.id, gatewayId: devGateway });
        const existingPrd = await sql`
          select id from gateway where org_id = ${tenant.orgId} and channel = 'prd'
        `;
        assert.equal(existingPrd.length, 0, 'PRD catalog fixture requires an isolated QA org');
        const token = sealSecret(tenant.token);
        await sql`
          insert into gateway
            (id, legacy_server_id, org_id, name, url, token_ciphertext, token_iv, auth_mode, channel)
          values (${prdGateway}, ${'qa-plugin-off-catalog-' + tenant.side}, ${tenant.orgId},
            'Synthetic QA worker catalog', ${wsOrigin}, ${token.ciphertext}, ${token.iv}, 'token', 'prd')
        `;
        priorLinks.push({ id: prdGateway, orgId: tenant.orgId });
      }
    }
    catalogScratch = await mkdtemp(join('/var/tmp', 'minion-plugin-off-'));
    const catalogPath = join(catalogScratch, 'catalog.json');
    await writeFile(catalogPath, '[]');
    const emptyOutbound = Object.fromEntries(OUTBOUND_SERVICE_ENV_KEYS.map((key) => [key, '']));
    child = spawn(
      process.execPath,
      [
        '--max-old-space-size=2048',
        '--disable-warning=DEP0205',
        '--import',
        fileURLToPath(new URL('./plugin-off-loopback.mjs', import.meta.url)),
        'node_modules/vite/bin/vite.js',
        'dev',
        '--config',
        'scripts/qa/plugin-off-vite.config.ts',
        '--port',
        '5199',
        '--strictPort',
        '--host',
        '127.0.0.1',
      ],
      {
        env: {
          PATH: process.env.PATH,
          ...env,
          ...emptyOutbound,
          WORKFORCE_INTERNAL_URL: workforce.origin,
          HUB_WORKFORCE_SHARED_SECRET: workforce.secret,
          PUBLIC_DEFAULT_ORG_SLUG: 'qa-business',
          // Released per organization (spec 214): on for both, so the page is checked in each.
          HUB_COSTS_RESULT_214_ORG_IDS: `${ORG_BUSINESS},${PLUGINS_OFF_ORG}`,
          MINION_GATEWAY_URL: wsOrigin,
          REGISTRY_CATALOG_PATH: catalogPath,
          VITE_CACHE_DIR: '',
          PLUGIN_OFF_VITE_CACHE_DIR: process.env.PLUGIN_OFF_VITE_CACHE_DIR,
        },
        stdio: ['ignore', 'inherit', 'inherit'],
        detached: true,
      },
    );
    child.once('exit', (code, signal) => {
      appExit = { code, signal, expected: stoppingApp, stage };
      if (!stoppingApp)
        process.stderr.write(`Synthetic QA Hub exited unexpectedly: ${JSON.stringify(appExit)}\n`);
    });
    stage = 'local QA Hub and Chromium';
    await waitForHub(child);
    // Browser request routing disables Chromium's HTTP cache for the entire
    // context. A deny-only proxy preserves caching across the route inventory.
    browserDenyProxy = await startBrowserDenyProxy([base, authOrigin, transport.origin]);
    browser = await chromium.launch({ headless: true, args: browserDenyProxy.args });
    async function login(person: string, tenant: Tenant, pinOrg = false) {
      const context = await browser!.newContext({
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        serviceWorkers: 'block',
        reducedMotion: 'reduce',
      });
      contexts.push(context);
      await context.addCookies([{ name: 'minion-build-channel', value: 'dev', url: base }]);
      await context.addInitScript(() => {
        sessionStorage.setItem('minion-dash-build-channel', 'dev');
        localStorage.setItem('minion-agent-notes-open', '1');
      });
      await context.routeWebSocket(
        (url) =>
          ![wsOrigin, base.replace(/^http/, 'ws'), authOrigin.replace(/^http/, 'ws')].includes(
            url.origin,
          ),
        (route) => route.close({ code: 1008, reason: 'Synthetic loopback only' }),
      );
      // The application uses the fixture gateway and Supabase transports. Suppress
      // only the Vite development reloader to model a deployed browser document.
      await context.routeWebSocket(
        (url) => url.origin === base.replace(/^http/, 'ws') && url.searchParams.has('token'),
        (route) => route.close({ code: 1000, reason: 'QA keeps documents stable' }),
      );
      const email = personaEmail(person);
      const prefix = `QA_${person
        .replace(/^tenancy\.user\./, '')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')}`;
      assert(personas[`${prefix}_PASSWORD`], 'Seeded persona password missing from .env.qa.local');
      const login = await context.request.post(base + '/api/auth/password-login', {
        data: { identifier: email, password: personas[`${prefix}_PASSWORD`] },
      });
      assert.equal(login.status(), 200, `Real GoTrue sign-in for ${person}`);
      if (pinOrg) {
        const selected = await context.request.post(base + '/api/active-org', {
          data: { orgId: tenant.orgId },
        });
        assert.equal(selected.status(), 200, 'Platform fixture organization membership');
      }
      const me = await context.request.get(base + '/api/me');
      assert.equal(me.status(), 200);
      const actor = await me.json();
      assert.equal(actor.email, email);
      assert.equal(typeof actor.id, 'string', 'Verified profile ID');
      actorIds.set(context, actor.id);
      const ui = await context.request.get(base + '/api/plugins/ui-list');
      const data = await ui.json();
      if (selectedMatrix !== 'compare') {
        assert.equal(data.orgId, tenant.orgId, 'Signed-in active org');
        assert.equal(data.gatewayId, gatewayId(tenant), 'Signed-in DEV gateway lease');
      }
      return context;
    }

    stage = 'sign in as both administrators and a CRM member';
    const [a, b] = tenants;
    const aAdmin = await login(PLUGIN_PROOF_PERSONAS.aAdmin, a);
    const bAdmin = await login(PLUGIN_PROOF_PERSONAS.bAdmin, b);
    const aMember = await login(PLUGIN_PROOF_PERSONAS.aMember, a);
    const bMember = await login(PLUGIN_PROOF_PERSONAS.bMember, b);
    const staff = await login(PLUGIN_PROOF_PERSONAS.bStaff, b);
    record('Five signed-in synthetic sessions on their explicit DEV gateway', {
      orgs: [a.orgId, b.orgId],
    });
    switches.push({ context: bAdmin, tenant: b }, { context: aAdmin, tenant: a });
    await setWhatsApp(aAdmin, a, true);
    await setWhatsApp(bAdmin, b, true);
    stage = 'warm the dev server';
    // The first visit compiles every module. Do it before any timed check starts.
    const warm = await aAdmin.newPage();
    for (const path of ['/account/connections', '/home', contactPath(a), '/channels/whatsapp']) {
      await warm.goto(base + path, { timeout: 120_000 });
      await warm.waitForLoadState('networkidle', { timeout: 120_000 }).catch(() => {});
    }
    await warm.close();
    // An empty body is refused before any dispatch; it only compiles the send routes.
    for (const path of [
      '/api/messages/send',
      `/api${contactPath(a).replace('/crm/', '/crm/contacts/')}/message`,
    ]) {
      const refusal = await aAdmin.request.post(base + path, { data: {}, timeout: 120_000 });
      assert.equal(refusal.status(), 400, `${path} refuses an empty send`);
    }
    assert.equal(transport.dispatches.length, 0);
    if (selectedMatrix === 'compare') {
      stage = 'like-for-like readiness comparison';
      assert(process.argv[3], 'Comparison requires a JSON file of exact persona/path cells');
      const selection = JSON.parse(await readFile(process.argv[3], 'utf8')) as Array<{
        persona: string;
        path: string;
      }>;
      assert(selection.length > 0, 'Explicit comparison cells');
      comparisonCells = selection;
      const comparison = new Map<string, Set<string>>();
      for (const { persona, path } of selection) {
        assert(path.startsWith('/') && !path.includes('?'), 'Parameter-free comparison path');
        const paths = comparison.get(persona) ?? new Set<string>();
        paths.add('manifest:' + path);
        comparison.set(persona, paths);
      }
      await setWhatsApp(bAdmin, b, false);
      const { qualifyPageMatrix } = await import('./plugin-off-page-matrix');
      await qualifyPageMatrix(
        {
          base,
          scan: async () => {}, // Comparison is readiness only, never Off qualification.
          diagnostics: process.env.PLUGIN_OFF_PROOF_DIAGNOSTICS === '1',
          screenshot,
          report: (check, detail) => {
            if (check !== 'W0 browser page cell') receipts.push({ check, detail });
            appendFileSync(routeReceipt, JSON.stringify({ check, detail }) + '\n');
          },
          personas: [
            {
              state: 'on',
              role: 'admin',
              context: aAdmin,
              orgId: a.orgId,
              profileId: actorIds.get(aAdmin)!,
            },
            {
              state: 'off',
              role: 'admin',
              context: bAdmin,
              orgId: b.orgId,
              profileId: actorIds.get(bAdmin)!,
            },
            {
              state: 'off',
              role: 'member',
              context: bMember,
              orgId: b.orgId,
              profileId: actorIds.get(bMember)!,
            },
            {
              state: 'off',
              role: 'staff',
              context: staff,
              orgId: b.orgId,
              profileId: actorIds.get(staff)!,
            },
          ],
        },
        comparison,
      );
      matricesPassed = true;
      return;
    }
    const staffTab = await staff.newPage();
    witness = staffTab;
    let staffTopicJoins = 0;
    let staffPluginReads = 0;
    staffTab.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname.startsWith('/realtime/')) {
        socket.on('framesent', ({ payload }) => {
          if (
            payload.toString().includes('phx_join') &&
            payload.toString().includes(':crm-messages:v1:')
          )
            staffTopicJoins++;
        });
      }
    });
    staffTab.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/plugins/ui-list') staffPluginReads++;
    });
    assert.equal((await staffTab.goto(base + '/account/connections'))?.status(), 200);
    await expect(staffTab.locator('[data-channel="whatsapp"]').first()).toBeVisible();

    stage = 'native composer and sendable catalog preflight';
    const accountId = pluginProofAccount('on', 'whatsapp');
    const chatId = pluginProofChat('on', 'whatsapp', 0);
    const accountsResponse = await aMember.request.get(
      base + '/api/messages?view=accounts&channel=whatsapp&buildChannel=dev',
    );
    assert.equal(accountsResponse.status(), 200);
    assert(
      (await accountsResponse.json()).accounts.some(
        (item: { accountId: string; sendable: boolean }) =>
          item.accountId === accountId && item.sendable,
      ),
      'Expected sendable account from the real scoped catalog',
    );
    const native = await aMember.newPage();
    witness = native;
    const nativeLive = witnessRealtime(native);
    const nativeUrl =
      base + '/channels/whatsapp?' + new URLSearchParams({ account: accountId, chat: chatId });
    assert.equal((await native.goto(nativeUrl))?.status(), 200);
    const composer = native.locator('[data-composer-channel="whatsapp"]');
    try {
      await expect(composer).toBeVisible();
    } catch {
      // A cold Vite optimization can invalidate the first client's module graph.
      assert.equal((await native.goto(nativeUrl))?.status(), 200);
      await expect(composer).toBeVisible({ timeout: 35_000 });
    }
    await screenshot(native, 'a-whatsapp-on');
    record('A native composer and catalog visible, held sender ready');

    stage = 'B cold Off and A positive control';
    await setWhatsApp(bAdmin, b, false);
    const bGatewayRequests: string[] = [];
    for (const context of [bAdmin, bMember, staff]) {
      context.on('request', (request) => {
        const url = new URL(request.url());
        if (url.origin === transport.origin && url.pathname.startsWith('/plugins/whatsapp/')) {
          bGatewayRequests.push(url.pathname);
        }
      });
    }
    const api = await bAdmin.request.get(base + '/api/plugins/ui-list');
    const inventory = await api.json();
    assert.equal(inventory.orgId, b.orgId);
    assert(
      inventory.off?.includes('whatsapp'),
      'B authoritative inventory must observe the committed Off row',
    );
    assert(!inventory.entries.some((item: { pluginId: string }) => item.pluginId === 'whatsapp'));
    const beforeFocus = staffPluginReads;
    await staffTab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(staffTab.locator('[data-channel="whatsapp"]').first()).toBeVisible();
    assert.equal(staffTopicJoins, 0, 'Staff may not subscribe to CRM recipient topics');
    assert.equal(
      staffPluginReads,
      beforeFocus,
      'Focusing staff account screen may not refresh plugins',
    );
    const staffLink = await staff.request.post(
      base + `/api/users/${actorIds.get(staff)}/identities/verify-request`,
      {
        data: { channel: 'whatsapp', channelUserId: '12025550198' },
      },
    );
    assert.equal(staffLink.status(), 404);
    assert.deepEqual(await staffLink.json(), { code: 'plugin_disabled' });
    await staffTab.reload();
    await expect(staffTab.locator('[data-channel="telegram"]').first()).toBeVisible();
    await expect(staffTab.locator('[data-channel="whatsapp"]')).toHaveCount(0);
    await screenshot(staffTab, 'b-staff-off-after-reload');
    record('Staff has no CRM-topic subscription and reads Off on reload');
    const cellList = direct.flatMap((path) => [
      { path, state: 'on' as const, status: 200 },
      { path, state: 'off' as const, status: 404 },
    ]);
    validatePageCells(cellList);
    for (const cell of cellList) {
      const context = cell.state === 'on' ? aAdmin : bAdmin;
      const response = await context.request.get(base + cell.path, {
        headers: { accept: 'text/html' },
      });
      const landed = new URL(response.url()).pathname;
      assert.equal(
        response.status(),
        cell.status,
        `${cell.path} ${cell.state} (landed at ${landed})`,
      );
    }
    record('Three direct page refusals in B, with the corresponding On pages in A');

    stage = 'B retained contact record and Telegram composer';
    await sql`insert into messages
      (id, client_id, org_id, gateway_id, direction, channel, account_id, chat_id, sender_id, sender_name, content, occurred_at)
      values (${lateId}, ${'spec-208-' + lateId}, ${b.orgId}, ${legacyServerIdFor(b.orgId, false)}, 'inbound',
        'whatsapp', ${pluginProofAccount('off', 'whatsapp')}, ${pluginProofChat('off', 'whatsapp', 0)},
        ${pluginProofChat('off', 'whatsapp', 0)}, 'QA-OFF-WA-PEER', 'Synthetic message stored during Off', now())`;
    const contact = await bAdmin.newPage();
    witness = contact;
    const contactData = contact.waitForResponse(
      (response) => {
        const path = new URL(response.url()).pathname;
        return path.endsWith(contactPath(b) + '/__data.json') && response.ok();
      },
      { timeout: 40_000 },
    );
    assert.equal((await contact.goto(base + contactPath(b)))?.status(), 200);
    await expect(
      contact.locator('[data-plugin-record="contact-identities"]').first(),
    ).toBeVisible();
    const contactDataResponse = await contactData;
    assert.equal(contactDataResponse.status(), 200);
    const decoded = await decodePageRecords(await contactDataResponse.text());
    const crm = decoded.crm as {
      timeline: Array<{ channel?: string; source_id?: string; body?: string }>;
    };
    assert(
      crm.timeline.some(
        (item) =>
          item.channel === 'whatsapp' &&
          (item.source_id === lateId || item.body === 'Synthetic message stored during Off'),
      ),
      'Off record absent from decoded CRM timeline',
    );
    await contact.getByRole('button', { name: 'whatsapp', exact: true }).click();
    await expect(contact.locator('[data-plugin-record="message-history"]')).toContainText(
      'Synthetic message stored during Off',
    );
    await expect(contact.locator('[data-composer-channel="whatsapp"]')).toHaveCount(0);
    await scanWhatsAppOff(contact);
    await screenshot(contact, 'b-contact-off');
    await contact.getByRole('button', { name: 'telegram', exact: true }).click();
    await expect(contact.locator('[data-composer-channel="telegram"]')).toHaveCount(1);
    await screenshot(contact, 'b-contact-telegram');
    record(
      'B CRM retains a record committed during Off, withholds its composer and keeps Telegram',
    );

    stage = 'B cold dock with full eligible pages';
    const bHome = await bMember.newPage();
    witness = bHome;
    assert.equal((await bHome.goto(base + '/home'))?.status(), 200);
    const bDock = bHome.getByRole('complementary', { name: dockName });
    const telegramRows = bDock.locator('[data-channel="telegram"]');
    const loadMore = bDock.getByRole('button', { name: 'Load more' });
    const expectedLengths = [25, 50, PLUGIN_PROOF_CONVERSATIONS];
    for (const [index, length] of expectedLengths.entries()) {
      if (index > 0) await loadMore.click();
      await expect(telegramRows).toHaveCount(length);
      await expect(bDock.locator('[data-channel="whatsapp"]')).toHaveCount(0);
    }
    await expect(loadMore).toHaveCount(0);
    const rowNames = await telegramRows.locator('.name').allTextContents();
    assert.equal(
      new Set(rowNames).size,
      PLUGIN_PROOF_CONVERSATIONS,
      'No repeated conversation may survive paging',
    );
    await telegramRows.filter({ hasText: /QA-TG-PEER-0\b/ }).click();
    await expect(bDock.locator('[data-composer-channel="telegram"]')).toHaveCount(1);
    await expect(bDock.locator('[data-composer-channel="whatsapp"]')).toHaveCount(0);
    await screenshot(bHome, 'b-dock-telegram-cold');
    record('B cold dock has two full eligible pages, one tail row and one Telegram composer');

    stage = 'A send admitted, then Off before transport settles';
    witness = native;
    const openCrm = await aMember.newPage();
    const crmLive = witnessRealtime(openCrm);
    assert.equal((await openCrm.goto(base + contactPath(a)))?.status(), 200);
    await openCrm.getByRole('button', { name: 'whatsapp', exact: true }).click();
    const crmComposer = openCrm.locator('[data-composer-channel="whatsapp"]');
    await expect(crmComposer).toHaveCount(1);
    const aHome = await aMember.newPage();
    const dockLive = witnessRealtime(aHome);
    assert.equal((await aHome.goto(base + '/home'))?.status(), 200);
    const aDock = aHome.getByRole('complementary', { name: dockName });
    const aDockRows = aDock.locator('[data-channel="whatsapp"]');
    await aDockRows.filter({ hasText: /QA-ON-WA-PEER-0\b/ }).click();
    const aDockComposer = aDock.locator('[data-composer-channel="whatsapp"]');
    await expect(aDockComposer).toHaveCount(1);
    await expect(aDock.locator('.thread')).toContainText('Synthetic message 0');
    await aDockComposer.getByRole('textbox').fill('Synthetic unsubmitted dock draft');
    nativeLive.statuses.length = 0;
    assert.equal((await native.goto(nativeUrl))?.status(), 200);
    await expect(composer).toBeVisible();
    for (const [label, live] of [
      ['native', nativeLive],
      ['CRM', crmLive],
      ['dock', dockLive],
    ] as const) {
      await expect
        .poll(() => live.statuses.at(-1), { message: `Authorized Realtime join for ${label}` })
        .toBe('subscribed');
    }
    const sendText = 'Synthetic send held at the provider boundary';
    const waiter = transport.hold(sendText);
    const sendResponse = native
      .waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/messages/send' &&
          response.request().method() === 'POST',
      )
      .catch(() => null);
    await composer.locator('textarea').fill(sendText);
    await composer.locator('textarea').press('Enter');
    await Promise.race([
      waiter,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('Real Hub send never reached the transport barrier')),
          30_000,
        ),
      ),
    ]);
    assert.equal(transport.dispatches.at(-1)?.side, 'on');
    record('Authenticated native send reaches the offline dispatch barrier before Off');
    const liveProof = [nativeLive, crmLive, dockLive].map((live) => ({
      beforeDocuments: live.documents,
      live,
    }));
    const started = performance.now();
    await setWhatsApp(aAdmin, a, false);
    try {
      await Promise.all([
        expect(composer, 'native WhatsApp composer').toHaveCount(0, { timeout: 2000 }),
        expect(crmComposer, 'CRM WhatsApp composer').toHaveCount(0, { timeout: 2000 }),
        expect(aDockComposer, 'dock WhatsApp composer').toHaveCount(0, { timeout: 2000 }),
      ]);
    } finally {
      process.stdout.write(
        JSON.stringify(
          liveProof.map(({ live, beforeDocuments }) => ({
            statuses: live.statuses,
            hints: live.hints.filter((value) => value >= started).length,
            documentRequests: live.documents - beforeDocuments,
          })),
        ) + '\n',
      );
    }
    await expect(aDockRows).toHaveCount(0);
    await expect(aDock.locator('.thread')).toHaveCount(0);
    for (const { live, beforeDocuments } of liveProof) {
      assert.equal(
        live.documents,
        beforeDocuments,
        'Live withdrawal must keep the pre-existing document',
      );
      const hint = live.hints.find((time) => time >= started);
      assert(hint !== undefined, 'Expected a committed Realtime hint');
      assert(
        !live.inventoryRequests.some((time) => started <= time && time < hint),
        'Expected the hint before refreshing',
      );
    }
    await expect(
      native
        .locator('[data-send-receipt]')
        .or(native.getByText('This channel is off.', { exact: true }))
        .first(),
    ).toBeVisible({ timeout: 2000 });
    transport.release('accepted');
    assert.equal((await sendResponse)?.status(), 200);
    await expect(native.getByText('Sent', { exact: true })).toHaveCount(1);
    await screenshot(native, 'a-native-off-admitted-send');
    await expect(openCrm.locator('[data-plugin-record="message-history"]')).toContainText(
      'Synthetic message 0',
    );
    await screenshot(openCrm, 'a-crm-live-off');
    const refused = await aMember.request.post(base + '/api/messages/send', {
      data: {
        channel: 'whatsapp',
        accountId,
        chatId,
        text: 'Synthetic refused send',
        clientId: sendId,
        buildChannel: 'dev',
        gatewayId: gatewayId(a),
      },
    });
    assert.equal(refused.status(), 404);
    assert.deepEqual(await refused.json(), { code: 'plugin_disabled' });
    assert.equal(transport.dispatches.length, 1, 'Off send must not reach fixture transport');
    record('Realtime withdraws the native composer and one admitted send settles once');
    await aDock
      .locator('[data-channel="telegram"]')
      .filter({ hasText: /QA-TG-PEER-0\b/ })
      .click();
    await expect(aDock.locator('[data-composer-channel="telegram"]')).toHaveCount(1);
    await screenshot(aHome, 'a-dock-telegram-live-off');
    await setWhatsApp(aAdmin, a, true);
    await aDock.getByRole('button', { name: 'Back' }).click();
    await aDockRows.filter({ hasText: /QA-ON-WA-PEER-0\b/ }).click();
    await expect(aDockComposer.getByRole('textbox')).toHaveValue('');
    record(
      'A open WhatsApp dock thread vanishes on Off, Telegram works and the discarded draft stays gone',
    );
    stage = 'state-specific JSON observations';
    const observations: Observation[] = [];
    for (const [tenant, context] of [
      [a, aAdmin],
      [b, bAdmin],
    ] as const) {
      const profile = actorIds.get(context)!;
      const branch = async (path: string, key: string) => {
        const tab = await context.newPage();
        try {
          const packet = tab
            .waitForResponse(
              (response) =>
                new URL(response.url()).pathname.endsWith(path + '/__data.json') && response.ok(),
              { timeout: 40_000 },
            )
            .catch(() => null);
          assert.equal((await tab.goto(base + path))?.status(), 200);
          const response = await packet;
          assert(response, `No navigation data was received on ${path}`);
          const [actor, org] = (response.headers()['x-hub-screen-owner'] ?? '').split('|');
          assert.equal(actor, profile, `${path} wrong profile`);
          assert.equal(org, tenant.orgId, `${path} wrong active org`);
          const data = (await decodePageBranches(await response.text())).find((item) =>
            Object.hasOwn(item, key),
          );
          assert(data, `Missing page data at ${path} (${key})`);
          return data;
        } finally {
          await tab.close();
        }
      };
      const server = legacyServerIdFor(tenant.orgId, tenant.side === 'on');
      const account = pluginProofAccount(tenant.side, 'whatsapp');
      const links = `/api/servers/${server}/channels`;
      const door = matrixUuid(pluginProofId(tenant.side, 'door'));
      const endpoints: ReadonlyArray<[Observation['schema'], string]> = [
        ['ui-list', '/api/plugins/ui-list'],
        ['server-channels', links],
        ['server-channel', links + '/' + account],
        ['dev-copies', links + '/whatsapp-dev-copies'],
        ['accounts', '/api/crm/accounts'],
        ['picker', '/api/channels/identities'],
        ['follow-up', `/api/crm/doors/${door}/follow-up`],
        ['stats', `/api/messages/stats?channel=whatsapp&accountId=${account}`],
      ];
      for (const [schema, path] of endpoints) {
        const response = await context.request.get(base + path);
        const data = await response.json();
        if (schema === 'ui-list') assert.equal(data.orgId, tenant.orgId);
        observations.push({ schema, org: tenant.orgId, profile, status: response.status(), data });
      }
      for (const [schema, path, key] of [
        ['layout', '/crm', 'pluginsOff'],
        ['settings-plugins', '/settings/plugins', 'offEntries'],
        ['crm-contact', contactPath(tenant), 'crm'],
        ['crm-dashboard', '/crm', 'crm'],
      ] as const) {
        const data = await branch(path, key);
        observations.push({ schema, org: tenant.orgId, profile, status: 200, data });
      }
    }
    checkPluginOffEvidence(
      observations,
      {
        A: { org: a.orgId, profile: actorIds.get(aAdmin)! },
        B: { org: b.orgId, profile: actorIds.get(bAdmin)! },
      },
      lateId,
    );
    record('Decoded, actor-bound payloads agree with every A/B JSON schema');

    stage = 'B Settings enable row and organization switch';
    const settings = await bAdmin.newPage();
    witness = settings;
    assert.equal((await settings.goto(base + '/settings/plugins?plugin=whatsapp'))?.status(), 200);
    const offRow = settings.locator('[data-plugin-off-row="whatsapp"]');
    await expect(offRow.getByLabel('Enable WhatsApp')).toBeEnabled();
    await expect(offRow.locator('[data-plugin-still-sends]').first()).toBeVisible();
    await expect(settings.locator('iframe[src*="/plugins/whatsapp/"]')).toHaveCount(0);
    await scanWhatsAppOff(settings);
    await screenshot(settings, 'b-settings-whatsapp-off');
    record('B Settings retains the enable control and sender warning with no WhatsApp iframe');

    const both = await login(PLUGIN_PROOF_PERSONAS.both, a);
    const switcher = await both.newPage();
    witness = switcher;
    assert.equal((await switcher.goto(base + '/home'))?.status(), 200);
    const switchDock = switcher.getByRole('complementary', { name: dockName });
    await expect(switchDock.locator('[data-channel="whatsapp"]').first()).toBeVisible();
    await switcher.getByRole('button', { name: 'QA Business Org', exact: true }).click();
    await switcher.getByRole('menuitem', { name: /QA Plugin Proof Business/ }).click();
    await expect(
      switcher.getByRole('button', { name: 'QA Plugin Proof Business', exact: true }),
    ).toBeVisible();
    await expect(switchDock.locator('[data-channel="whatsapp"]')).toHaveCount(0);
    await expect(switchDock.locator('[data-channel="telegram"]').first()).toBeVisible();
    await screenshot(switcher, 'b-dock-after-org-switch');
    record('The same signed-in viewer switches organizations and sees only the eligible dock rows');
    assert.deepEqual(bGatewayRequests, [], 'B requests to the offline WhatsApp gateway UI');
    await switcher.close();
    await setWhatsApp(aAdmin, a, true);

    stage = 'same-target Settings sibling frame';
    const settingsOn = await aAdmin.newPage();
    witness = settingsOn;
    assert.equal(
      (await settingsOn.goto(base + '/settings/plugins?plugin=whatsapp'))?.status(),
      200,
    );
    const whatsAppFrame = settingsOn.locator('iframe[title="Plugin: whatsapp"]');
    await expect(
      whatsAppFrame.contentFrame().getByRole('heading', { name: 'QA channel controls' }),
    ).toBeVisible();
    const embedded = await whatsAppFrame.elementHandle();
    try {
      await togglePlugin(aAdmin, a, 'telegram', false);
      await expect(settingsOn.locator('[data-plugin-off-row="telegram"]')).toBeVisible();
      assert(
        embedded &&
          (await embedded.evaluate(
            (frame) =>
              frame.isConnected &&
              frame === document.querySelector('iframe[title="Plugin: whatsapp"]'),
          )),
      );
      await screenshot(settingsOn, 'a-settings-sibling-frame');
      record('Turning Telegram Off in a separate admin request preserves the WhatsApp iframe');
    } finally {
      await togglePlugin(aAdmin, a, 'telegram', true);
      await settingsOn.close();
    }

    assert.equal(transport.failure, undefined);
    focusedChecksPassed = true;
    // Keep the signed-in contexts but close the previously observed live tabs.
    for (const context of contexts) {
      for (const tab of context.pages()) await tab.close();
    }
    stage = 'signed-in qualification matrices';
    const failures: string[] = [];
    const matrix = async (name: string, run: () => Promise<void>) => {
      try {
        await run();
        record(name);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : name + ' failed';
        failures.push(name);
        receipts.push({ check: name + ' failed', detail: message });
        process.stderr.write(message + '\n');
      }
    };
    if (selectedMatrix !== 'pages')
      await matrix('Signed-in send outcome matrix', async () => {
        await qualifySendMatrix({
          base,
          nativeUrl,
          contactPath: contactPath(a),
          dockName,
          context: aMember,
          switchContext: await login(PLUGIN_PROOF_PERSONAS.both, a),
          transport,
          setWhatsApp: (enabled) => setWhatsApp(aAdmin, a, enabled),
          screenshot,
          report: record,
        });
        assert.equal(transport.failure, undefined);
      });
    if (selectedMatrix !== 'send') {
      await matrix('Signed-in route and visible-label matrix', async () => {
        const { qualifyPageMatrix } = await import('./plugin-off-page-matrix');
        const all = [
          {
            state: 'on',
            role: 'admin',
            context: aAdmin,
            platformContext: await login(platformPersona, a, true),
            orgId: a.orgId,
            profileId: actorIds.get(aAdmin)!,
          },
          {
            state: 'off',
            role: 'admin',
            context: bAdmin,
            platformContext: await login(platformPersona, b, true),
            orgId: b.orgId,
            profileId: actorIds.get(bAdmin)!,
          },
          {
            state: 'off',
            role: 'member',
            context: bMember,
            orgId: b.orgId,
            profileId: actorIds.get(bMember)!,
          },
          {
            state: 'off',
            role: 'staff',
            context: staff,
            orgId: b.orgId,
            profileId: actorIds.get(staff)!,
          },
          {
            state: 'on',
            role: 'member',
            context: aMember,
            orgId: a.orgId,
            profileId: actorIds.get(aMember)!,
          },
        ] as const;
        const selected = pagePersonas
          ? all.filter(({ state, role }) => pagePersonas.includes(state + '-' + role))
          : [...all];
        assert.equal(
          selected.length,
          pagePersonas?.length ?? all.length,
          'Known, unique QA personas',
        );
        await qualifyPageMatrix({
          base,
          scan: scanWhatsAppOff,
          screenshot,
          report: (check, detail) => {
            if (check !== 'W0 browser page cell') receipts.push({ check, detail });
            if (
              check === 'W0 browser page cell' ||
              check.startsWith('W0 browser persona admission')
            )
              appendFileSync(routeReceipt, JSON.stringify({ check, detail }) + '\n');
          },
          personas: selected,
        });
      });
      await matrix('Connected Workforce and off-plugin asset witnesses', async () => {
        assert.deepEqual(
          workforce.requests.filter(({ status }) => status !== 200),
          [],
          'Every connected Workforce fixture request was modelled and scoped',
        );
        record('Connected synthetic Workforce backend', {
          companies: [...new Set(workforce.requests.map(({ companyId }) => companyId))],
          requests: workforce.requests.length,
          offPluginAssetRequests: bGatewayRequests,
        });
        assert.deepEqual(bGatewayRequests, []);
      });
    }
    assert.deepEqual(failures, [], 'QA qualification matrices');
    matricesPassed = true;
  } finally {
    if (!focusedChecksPassed && witness && !witness.isClosed())
      await cleanup('failure screenshot', () => screenshot(witness!, 'failed-stage'));
    for (const { context, tenant } of switches)
      await cleanup('original switch', () => setWhatsApp(context, tenant, true));
    for (const context of contexts) await cleanup('browser context', () => context.close());
    if (browser) await cleanup('browser', () => browser!.close());
    if (browserDenyProxy) await cleanup('browser deny proxy', browserDenyProxy.close);
    stoppingApp = true;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      await cleanup('local QA Hub', async () => {
        const exited = once(child!, 'exit', { signal: AbortSignal.timeout(10_000) });
        process.kill(-child!.pid!, 'SIGTERM');
        await exited;
      });
    }
    await cleanup(
      'inbound message',
      () => sql`delete from messages where org_id = ${PLUGINS_OFF_ORG} and id = ${lateId}`,
    );
    for (const dispatch of transport.dispatches) {
      if (dispatch.clientId)
        await cleanup(
          'outbound message',
          () => sql`delete from messages
        where org_id = ${dispatch.orgId} and client_id = ${dispatch.clientId}`,
        );
    }
    for (const row of insertedChannels)
      await cleanup(
        'channel',
        () => sql`delete from channels where id = ${row.id} and tenant_id = ${row.orgId}`,
      );
    for (const row of priorRows)
      await cleanup(
        'gateway restore',
        () => sql`update gateway set url = ${row.url}, token_ciphertext = ${row.token_ciphertext},
      token_iv = ${row.token_iv} where id = ${row.id} and url = ${wsOrigin}`,
      );
    for (const row of platformLinks)
      await cleanup(
        'platform fixture DEV link',
        () => sql`delete from user_gateway
          where profile_id = ${row.profileId} and gateway_id = ${row.gatewayId}`,
      );
    for (const row of platformMemberships)
      await cleanup(
        'platform fixture membership',
        () => sql`delete from organization_members
          where profile_id = ${row.profileId} and organization_id = ${row.orgId}`,
      );
    for (const row of priorLinks)
      await cleanup(
        'gateway fixture',
        () => sql`delete from gateway where id = ${row.id}
      and org_id = ${row.orgId} and url = ${wsOrigin}`,
      );
    if (catalogScratch)
      await cleanup('synthetic catalog', () => rm(catalogScratch!, { recursive: true }));
    if (finance) await cleanup('finance fixture restoration', finance.restore);
    await cleanup('SQL connection', () => sql.end({ timeout: 5 }));
    await cleanup('offline transport', () => transport.close());
    await cleanup('synthetic Workforce', workforce.close);
    const sourceAtEnd = sourceReceipt();
    const sourceMatches =
      !sourceAtStart.unstaged &&
      !sourceAtEnd.unstaged &&
      sourceAtStart.head === sourceAtEnd.head &&
      sourceAtStart.indexTree === sourceAtEnd.indexTree;
    await writeFile(
      join(out, 'evidence.json'),
      JSON.stringify(
        {
          sourceAtStart,
          sourceAtEnd,
          sourceMatches,
          focusedChecksPassed,
          matricesPassed,
          selectedMatrix,
          comparisonOnly: selectedMatrix === 'compare',
          comparisonCells,
          financeFixture: finance?.receipt,
          appProcess: { oldSpaceLimitMiB: 2048, exit: appExit },
          stage,
          workforceRequests: workforce.requests,
          receipts,
        },
        null,
        2,
      ),
    );
    if (!sourceMatches) {
      process.stderr.write('The browser run did not use one consistent staged tree\n');
      process.exitCode = 1;
    }
    if (!focusedChecksPassed) process.stderr.write(`Stopped at ${stage}\n`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'Synthetic browser run failed'}\n`,
  );
  process.exitCode = 1;
});
