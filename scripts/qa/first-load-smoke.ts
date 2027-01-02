#!/usr/bin/env bun
/**
 * First page load and agenda on the disposable QA stack:
 *  1. the number of database calls stays within the budget below (counted by PostgreSQL itself);
 *  2. a role change, a simulated role, a gateway that moves, a plugin switched off, a removed
 *     member and an ended session all take effect on the very next request.
 */
import assert from 'node:assert/strict';
import { unflatten } from 'devalue';
import postgres from 'postgres';
import { matrixUuid, personaEmail, QA_PASSWORD } from './seed/ids';
import { ORG_BUSINESS } from './seed/tenancy';
import { validateQaDatabaseUrl } from './qa-database-guard';

/** Warm page-data requests, BEGIN/COMMIT included. Lower a number when a change saves calls; a
 *  higher one needs a reason in the pull request. */
const BUDGET: Record<string, number> = { '/work': 30, '/scheduling/calendar': 32 };
/** The agenda right after someone edits a schedule: the cached schedules are read again. */
const AGENDA_AFTER_EDIT = 39;

const base = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5199';
assert(['localhost', '127.0.0.1'].includes(new URL(base).hostname), 'Loopback synthetic QA only');
const sql = postgres(validateQaDatabaseUrl(process.env.SUPABASE_DB_URL).href, {
  max: 1,
  prepare: false,
  onnotice: () => {},
});
const gatewayIds = [matrixUuid('smoke.first-load', 'a'), matrixUuid('smoke.first-load', 'b')];
const jar = new Map<string, string>();

async function call(path: string, body?: unknown): Promise<Response> {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    redirect: 'manual',
    headers: {
      cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
      ...(body ? { 'content-type': 'application/json', origin: base } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  for (const raw of res.headers.getSetCookie()) {
    const pair = raw.split(';')[0]!;
    jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
  }
  return res;
}

interface Shell {
  roleSimulation: { active: boolean; eligible: boolean; generation: string; roles: unknown[] };
  permissions: { roles: string[] };
  organizations: { id: string }[];
  hosts: { channels: { serverId: string }[] };
  whatsappActive: boolean | null;
}
interface Loaded {
  shell: Shell;
  page: { items?: unknown[]; scheduling?: { hours: object; bookings: unknown[] } };
}
/** What a page must bring along before its call count means anything: a load that broke off makes
 *  fewer calls. The seed gives the agenda staff with working hours, and bookings every week. */
const COMPLETE: Record<string, (page: Loaded['page']) => boolean> = {
  '/work': (page) => Array.isArray(page.items),
  '/scheduling/calendar': ({ scheduling }) =>
    !!scheduling && Object.keys(scheduling.hours).length > 0 && scheduling.bookings.length > 0,
};
/** The data of one full first load, or where the server sent the browser instead. */
async function firstLoad(path: string): Promise<Loaded | string> {
  // The layout reuses a finished bundle for 2 s across requests; stay outside that window.
  await new Promise((done) => setTimeout(done, 2_200));
  const res = await call(`/en${path}/__data.json`);
  const text = await res.text();
  const first = JSON.parse(text.split('\n')[0]!) as {
    type: string;
    location?: string;
    nodes?: ({ type: string; data: never } | null)[];
  };
  if (first.type === 'redirect') return first.location!;
  const nodes = first.nodes ?? [];
  const broken = nodes.find((node) => node?.type === 'error');
  assert(!broken, `${path}: a load failed: ${JSON.stringify(broken)}`);
  const [layout, page] = [nodes[1], nodes.at(-1)];
  assert(layout?.type === 'data' && page?.type === 'data', `${path} ${res.status}: no page data`);
  return { shell: unflatten(layout.data) as Shell, page: unflatten(page.data) as Loaded['page'] };
}
async function shell(): Promise<Shell> {
  const data = await firstLoad('/home');
  assert(typeof data !== 'string', `unexpected redirect to ${String(data)}`);
  return data.shell;
}
/** Calls the Hub's two database roles have made so far. */
async function callsSoFar(): Promise<number> {
  const [row] = await sql`
    select coalesce(sum(calls), 0)::int as calls from extensions.pg_stat_statements
    where userid in ('postgres'::regrole, 'app_ledger'::regrole)
      and query not like '%pg_stat_statements%'`;
  return row!.calls as number;
}
/** Database calls of one page-data request: the lowest of three, so a new connection's own
 *  start-up query never counts as growth. */
async function databaseCalls(path: string, prepare?: () => Promise<unknown>): Promise<number> {
  const counts: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    await prepare?.();
    const before = await callsSoFar();
    const data = await firstLoad(path);
    assert(typeof data !== 'string', `${path} redirected to ${String(data)}`);
    assert(COMPLETE[path]!(data.page), `${path}: the page's own data is missing`);
    counts.push((await callsSoFar()) - before);
  }
  return Math.min(...counts);
}

const email = personaEmail('tenancy.user.owner');
const [member] = await sql`
  select m.profile_id as id, m.role from organization_members m join profiles p on p.id = m.profile_id
  where m.organization_id = ${ORG_BUSINESS} and p.email = ${email}`;
assert(member, 'Seeded owner');
const setRole = (role: string) =>
  sql.begin(async (tx) => {
    await tx`delete from member_roles where org_id = ${ORG_BUSINESS} and profile_id = ${member.id}`;
    await tx`insert into member_roles(org_id, profile_id, role_key) values (${ORG_BUSINESS}, ${member.id}, ${role})`;
  });
const addMember = () => sql`
  insert into organization_members(organization_id, profile_id, role)
  values (${ORG_BUSINESS}, ${member.id}, ${member.role}) on conflict do nothing`;
const holdGateway = (id: string) => sql`
  insert into gateway_lease(org_id, channel, gateway_id, expires_at)
  values (${ORG_BUSINESS}, 'prd', ${id}, now() + interval '1 hour')
  on conflict (org_id, channel) do update set gateway_id = excluded.gateway_id, expires_at = excluded.expires_at`;
const [oldLease] =
  await sql`select * from gateway_lease where org_id = ${ORG_BUSINESS} and channel = 'prd'`;

try {
  for (const id of gatewayIds) {
    await sql`insert into gateway(id, legacy_server_id, name, url, token_ciphertext, org_id, channel)
      values (${id}, ${id}, 'Smoke gateway', ${'http://127.0.0.1:9/' + id}, 'made-up', ${ORG_BUSINESS}, 'prd') on conflict do nothing`;
    await sql`insert into user_gateway(profile_id, gateway_id) values (${member.id}, ${id}) on conflict do nothing`;
  }
  await holdGateway(gatewayIds[0]!);
  const login = { identifier: email, password: process.env.QA_SEED_PASSWORD ?? QA_PASSWORD };
  let res = await call('/api/auth/password-login', login);
  if (res.status === 429) {
    await new Promise((done) => setTimeout(done, 61_000)); // shared limit: 5 logins per minute
    res = await call('/api/auth/password-login', login);
  }
  assert.equal(res.status, 200, 'login');
  assert.equal((await call('/api/active-org', { orgId: ORG_BUSINESS })).status, 200, 'active org');

  const over: string[] = [];
  for (const [path, budget] of Object.entries(BUDGET)) {
    await firstLoad(path); // fill this process's caches
    const count = await databaseCalls(path);
    console.log(`${path}: ${count} database calls (budget ${budget})`);
    if (count > budget) over.push(`${path}: ${count} > ${budget}`);
  }
  const edited = await databaseCalls(
    '/scheduling/calendar',
    () => sql`update sched_schedules set name = name where org_id = ${ORG_BUSINESS}`,
  );
  console.log(
    `/scheduling/calendar after a schedule edit: ${edited} (budget ${AGENDA_AFTER_EDIT})`,
  );
  if (edited > AGENDA_AFTER_EDIT)
    over.push(`agenda after an edit: ${edited} > ${AGENDA_AFTER_EDIT}`);
  assert.deepEqual(over, [], 'more database calls than the budget');

  let now = await shell();
  assert.deepEqual(now.permissions.roles, ['owner']);
  assert(now.roleSimulation.eligible && now.roleSimulation.roles.length > 0, 'owner role picker');
  assert.equal(now.hosts.channels[0]?.serverId, gatewayIds[0]);
  assert.equal(now.whatsappActive, true);

  await holdGateway(gatewayIds[1]!);
  assert.equal((await shell()).hosts.channels[0]?.serverId, gatewayIds[1], 'gateway moved');
  await sql`insert into plugin_org_disabled(org_id, gateway_id, plugin_id) values (${ORG_BUSINESS}, ${gatewayIds[1]!}, 'whatsapp')`;
  assert.equal((await shell()).whatsappActive, false, 'plugin switched off');

  await setRole('viewer');
  now = await shell();
  assert.deepEqual(now.permissions.roles, ['viewer'], 'role changed');
  assert.deepEqual([now.roleSimulation.eligible, now.roleSimulation.roles], [false, []]);
  await setRole('owner');
  now = await shell();
  assert.equal(now.roleSimulation.eligible, true, 'role changed back');

  res = await call('/api/me/role-simulation', {
    generation: now.roleSimulation.generation,
    returnTo: '/en/home',
    roleKey: 'viewer',
  });
  assert.equal(res.status, 200, 'start simulation');
  now = await shell();
  assert.equal(now.roleSimulation.active, true, 'simulated role');
  assert.deepEqual(now.permissions.roles, ['viewer']);
  await sql`delete from app_role_simulations where profile_id = ${member.id}`;
  assert.equal((await shell()).roleSimulation.active, false, 'simulation ended');

  await sql`delete from organization_members where organization_id = ${ORG_BUSINESS} and profile_id = ${member.id}`;
  const removed = await firstLoad('/home');
  assert(
    typeof removed === 'string' || !removed.shell.organizations.some((o) => o.id === ORG_BUSINESS),
    'removed member',
  );
  await addMember();
  await setRole('owner');
  await call('/api/active-org', { orgId: ORG_BUSINESS });
  assert(
    (await shell()).organizations.some((o) => o.id === ORG_BUSINESS),
    'member again',
  );

  await sql`delete from auth.sessions where id =
    (select id from auth.sessions where user_id = ${member.id} order by created_at desc limit 1)`;
  const ended = await firstLoad('/home');
  assert(typeof ended === 'string' && ended.includes('/login'), 'ended session goes to login');
  console.log('first load: every change took effect on the next request');
} finally {
  await addMember();
  await setRole('owner');
  await sql`delete from gateway where id = any(${gatewayIds}::uuid[])`;
  if (oldLease) await sql`insert into gateway_lease ${sql(oldLease)} on conflict do nothing`;
  await sql.end();
}
