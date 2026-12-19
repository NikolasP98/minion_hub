import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { isHttpError, type Handle, type RequestEvent } from '@sveltejs/kit';
import { cached, configureCache, keys, MemoryBackend } from '@minion-stack/cache';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentAmbientOrgTx } from '$server/db/ambient-org-tx';
import {
  openOperatorNativeChild,
  type OperatorNativeChild,
} from '$server/test-utils/operator-native-child';
import { resolveCapabilities, type CapabilityOverrideRow } from '$server/services/rbac.service';
import { handle } from './hooks.server';
import { GET as offers } from './routes/api/pos/contacts/[id]/next-offers/+server';
import { GET as tickets } from './routes/api/pos/tickets/+server';

const { identity } = vi.hoisted(() => ({ identity: vi.fn() }));
vi.mock('$server/auth/resolve-identity', () => ({ resolveIdentity: identity }));
vi.mock('$server/env-hoist', () => ({}));
vi.mock('$env/dynamic/private', () => ({ env: { SERVER_TIMING_SAMPLE_RATE: '0' } }));
vi.mock('$lib/server/posthog', () => ({
  getPostHogClient: async () => null,
  captureServerEvent: vi.fn(),
}));
vi.mock('$lib/server/cache', () => ({
  initCache: async () => {},
  initCacheDataPlane: async () => {},
}));
vi.mock('@sentry/sveltekit', () => ({
  init: vi.fn(),
  sentryHandle:
    () =>
    ({ event, resolve }: Parameters<Handle>[0]) =>
      resolve(event),
  handleErrorWithSentry: (handler: unknown) => handler,
}));
vi.mock('$lib/i18n', () => ({
  i18n: {
    handle:
      () =>
      ({ event, resolve }: Parameters<Handle>[0]) =>
        resolve(event),
  },
}));
vi.mock('$server/db/pg-pool', async (load) => ({
  ...(await load<typeof import('$server/db/pg-pool')>()),
  // All actual Hook/Drizzle DB work is bound to the same checked max:1 pool.
  // Ownership mutations in the fixture use its separate controller connection.
  getPgClient: () => requestDb,
  getRlsPgClient: () => requestDb,
}));
vi.mock('$server/services/pos-next-offers.service', async (load) => {
  const actual = await load<typeof import('$server/services/pos-next-offers.service')>();
  return {
    ...actual,
    readPosNextOffers: async (...[tx, contact]: Parameters<typeof actual.readPosNextOffers>) => {
      snapshot = await observeSnapshot(tx);
      return actual.readPosNextOffers(tx, contact);
    },
  };
});

type Snapshot = {
  role: string;
  org: string;
  actor: string;
  mode: string;
  isolation: string;
  pid: number;
};
function observeSnapshot(tx: import('$server/db/with-org-core').CoreTx) {
  return tx
    .execute<Snapshot>(
      sql`select current_user as role,
    current_setting('app.current_org_id') as org, current_setting('app.current_profile_id') as actor,
    current_setting('transaction_read_only') as mode,
    current_setting('transaction_isolation') as isolation, pg_backend_pid() as pid`,
    )
    .then(([row]) => row);
}

const kitPath = '@sveltejs/kit/internal/server';
const kit = (await import(kitPath)) as {
  with_request_store<T>(store: unknown, fn: () => T): T;
};
const org = randomUUID();
const foreignOrg = randomUUID();
const personalOrg = randomUUID();
const member = randomUUID();
const admin = randomUUID();
const contact = randomUUID();
const foreignContact = randomUUID();
const buyer = randomUUID();
const coldContact = randomUUID();
const base = randomUUID();
const pair = randomUUID();
const adminSession = randomUUID();
const ticket = randomUUID();

let fixture: OperatorNativeChild;
let requestDb: postgres.Sql;
let snapshot: Snapshot | undefined;
let trace: string[] = [];

function actor(
  profileId = member,
  tenantId = org,
  role: 'user' | 'admin' = 'user',
  authSessionId?: string,
): App.Locals {
  return {
    user: {
      id: profileId,
      supabaseId: profileId,
      email: 'fixture@invalid.test',
      displayName: null,
      role,
    },
    tenantCtx: { tenantId, db: {} as NonNullable<App.Locals['tenantCtx']>['db'] },
    orgId: tenantId,
    orgKind: tenantId === personalOrg ? 'personal' : 'business',
    authSessionId,
  };
}

const OFFERS_ROUTE = '/api/pos/contacts/[id]/next-offers';
async function request(
  locals: App.Locals,
  options: { id?: string; neighboringTickets?: boolean; afterGuards?: () => Promise<void> } = {},
) {
  const id = options.id ?? contact;
  const route = options.neighboringTickets ? '/api/pos/tickets' : OFFERS_ROUTE;
  const path = options.neighboringTickets ? route : `/api/pos/contacts/${id}/next-offers`;
  const url = new URL(path, 'http://127.0.0.1');
  const event = {
    url,
    route: { id: route },
    params: { id },
    request: new Request(url),
    locals: {},
    cookies: { get: () => undefined },
    setHeaders: vi.fn(),
  } as unknown as RequestEvent;
  identity.mockResolvedValue({ locals, bypassGate: false });
  let reachedHandler = false;
  let ambient: Snapshot | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      kit.with_request_store(
        {
          event,
          state: {
            tracing: {
              record_span: ({ fn }: { fn: (span: undefined) => unknown }) => fn(undefined),
            },
          },
        },
        () =>
          handle({
            event,
            resolve: async (ev) => {
              reachedHandler = true;
              const current = currentAmbientOrgTx();
              if (current) ambient = await observeSnapshot(current.tx);
              await options.afterGuards?.();
              // SvelteKit's real resolver maps these handler HttpErrors to status codes.
              try {
                return await (options.neighboringTickets
                  ? tickets(ev)
                  : offers(ev as Parameters<typeof offers>[0]));
              } catch (cause) {
                if (isHttpError(cause)) return Response.json(cause.body, { status: cause.status });
                throw cause;
              }
            },
          }),
      ),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('POS hook did not release the one-connection RLS pool')),
          3000,
        );
      }),
    ]);
    return { response, reachedHandler, ambient, locals: event.locals };
  } finally {
    clearTimeout(timeout);
  }
}

async function warmLegacy(profileId = member, tenantId = org) {
  const rules = await fixture.owner<CapabilityOverrideRow[]>`
    select * from permission_rules where org_id = ${tenantId} and role_key = 'staff'
  `;
  await cached(keys.hub('rbac-caps', { t: tenantId, u: profileId }), { ttl: '2m' }, async () => ({
    roles: ['staff'],
    rules,
  }));
}

async function expectNoOffers(result: Awaited<ReturnType<typeof request>>, status: number) {
  expect(result.response.status).toBe(status);
  expect(snapshot).toBeUndefined();
  expect(trace.some((query) => query.includes('from pos_tickets'))).toBe(false);
  expect(await result.response.json()).not.toHaveProperty('bought');
}

describe('POS next offers native hook chain', () => {
  beforeAll(async () => {
    fixture = await openOperatorNativeChild('offers');
    const owner = fixture.owner;
    // Local auth prerequisite for testing the real session simulation lookup.
    await owner.unsafe(`create table auth.sessions (
      id uuid primary key, user_id uuid not null references auth.users(id), not_after timestamptz
    )`);
    for (const migration of [
      '20261024000000_app_nav_config',
      '20261108010000_role_simulation',
      '20261116190000_operator_authority_bridge',
      '20261206160000_org_apps',
    ]) {
      await owner.unsafe(
        await readFile(new URL(`../supabase/migrations/${migration}.sql`, import.meta.url), 'utf8'),
      );
    }
    requestDb = postgres(fixture.url.href, {
      max: 1,
      prepare: false,
      connect_timeout: 2,
      connection: { statement_timeout: 1500 },
      debug: (_connection, query) => trace.push(query),
    });
    await owner`insert into organizations (id,name,kind) values
      (${org},'Offers fixture','business'),(${foreignOrg},'Other fixture','business'),(${personalOrg},'Personal fixture','personal')`;
    for (const [id, mail, role] of [
      [member, 'member@invalid.test', 'user'],
      [admin, 'admin@invalid.test', 'admin'],
    ]) {
      await owner`insert into auth.users (id,email) values (${id},${mail})`;
      await owner`insert into profiles (id,email,role) values (${id},${mail},${role})`;
    }
    for (const [key, rank] of [
      ['owner', 100],
      ['admin', 90],
      ['manager', 60],
      ['staff', 40],
      ['viewer', 10],
    ] as const) {
      await owner`insert into permission_roles (key,name,rank) values (${key},${key},${rank}) on conflict do nothing`;
    }
    await owner`insert into organization_members (organization_id,profile_id,role) values
      (${org},${member},'member'),(${org},${admin},'member'),(${personalOrg},${member},'member')`;
    await owner`insert into member_roles (org_id,profile_id,role_key) values
      (${org},${member},'staff'),(${org},${admin},'staff'),(${personalOrg},${member},'staff')`;
    await owner`insert into permission_rules (org_id,role_key,module,can_view) values
      (${org},'staff','crm',true),(${org},'staff','pos',true),(${org},'viewer','crm',true),(${org},'viewer','pos',false),
      (${personalOrg},'staff','pos',true)`;
    await owner`insert into crm_contacts (id,org_id,owner_id,source) values
      (${contact},${org},${admin},'test'),(${buyer},${org},null,'test'),(${coldContact},${org},null,'test'),
      (${foreignContact},${foreignOrg},null,'test')`;
    const shift = randomUUID();
    const otherTicket = randomUUID();
    await owner`insert into pos_shifts (id,org_id) values (${shift},${org})`;
    await owner`insert into fin_products (id,org_id,code,name,unit_price) values
      (${base},${org},'BASE','Fixture cleanser',25),(${pair},${org},'PAIR','Fixture moisturizer',36)`;
    await owner`insert into pos_tickets (id,org_id,shift_id,crm_contact_id,subtotal,total) values
      (${ticket},${org},${shift},${contact},25,25),(${otherTicket},${org},${shift},${buyer},61,61)`;
    await owner`insert into pos_ticket_lines (org_id,ticket_id,kind,description,qty,unit_price,total,line_no,fin_product_id)
      values (${org},${ticket},'product','Base',1,25,25,1,${base}),
        (${org},${otherTicket},'product','Base',1,25,25,1,${base}),
        (${org},${otherTicket},'product','Pair',1,36,36,2,${pair})`;
    await owner`insert into auth.sessions (id,user_id) values (${adminSession},${admin})`;
    await owner`insert into app_role_simulations (session_id,profile_id,org_id,role_key,generation,expires_at)
      values (${adminSession},${admin},${org},'viewer',${randomUUID()},now() + interval '1 hour')`;
  }, 30_000);

  beforeEach(async () => {
    const owner = fixture.owner;
    await owner`delete from app_modules where org_id = ${org}`;
    await owner`insert into org_apps (org_id,app) values (${org},'clinic'),(${org},'extras') on conflict do nothing`;
    await owner`update permission_rules set can_view=true,if_owner=false where org_id=${org} and role_key='staff'`;
    await owner`insert into organization_members (organization_id,profile_id,role) values
      (${org},${member},'member') on conflict do nothing`;
    configureCache({ namespace: 'spec163', backend: new MemoryBackend() });
    await warmLegacy();
    trace = [];
    snapshot = undefined;
  });

  afterAll(async () => {
    await requestDb?.end({ timeout: 3 });
    await fixture?.close();
  });

  it('completes on one RLS connection in a private read-only snapshot and keeps tickets ambient', async () => {
    const result = await request(actor());
    expect(result.response.status).toBe(200);
    expect(result.ambient).toBeUndefined();
    expect(snapshot).toMatchObject({
      role: 'app_ledger',
      org,
      actor: member,
      mode: 'on',
      isolation: 'repeatable read',
    });
    expect(trace.filter((query) => /^begin\b/i.test(query))).toHaveLength(1);
    expect(await result.response.json()).toMatchObject({
      bought: [{ productId: base, name: 'Fixture cleanser', qty: 1 }],
      suggestions: [{ productId: pair, name: 'Fixture moisturizer', unitPrice: 36, coBuyers: 1 }],
      topSellers: [],
    });

    trace = [];
    const control = await request(actor(), { neighboringTickets: true });
    expect(control.response.status).toBe(200);
    expect(control.ambient).toMatchObject({
      role: 'app_ledger',
      org,
      actor: member,
      mode: 'off',
      isolation: 'read committed',
      pid: snapshot?.pid,
    });
    expect(trace.filter((query) => /^begin\b/i.test(query))).toHaveLength(1);
    expect(await control.response.json()).toContainEqual(expect.objectContaining({ id: ticket }));
  });

  it.each(['crm', 'pos'])(
    'rejects revoked %s view despite prewarmed legacy grants',
    async (module) => {
      await fixture.owner`update permission_rules set can_view=false where org_id=${org} and role_key='staff' and module=${module}`;
      expect((await resolveCapabilities(org, member)).can(module, 'view')).toBe(true);
      const result = await request(actor());
      expect(result.reachedHandler).toBe(true);
      await expectNoOffers(result, 403);
    },
  );

  it('uses fresh owner scope over a warmed unrestricted CRM grant and still admits owned contacts', async () => {
    await fixture.owner`update permission_rules set if_owner=true where org_id=${org} and role_key='staff' and module='crm'`;
    expect((await resolveCapabilities(org, member)).ownerScoped('crm')).toBe(false);
    await expectNoOffers(await request(actor()), 404);
    await fixture.owner`update crm_contacts set owner_id=${member} where id=${contact}`;
    try {
      expect((await request(actor())).response.status).toBe(200);
    } finally {
      await fixture.owner`update crm_contacts set owner_id=${admin} where id=${contact}`;
    }
  });

  it('rejects foreign contacts and revoked membership even when the outer POS check was admitted', async () => {
    await expectNoOffers(await request(actor(), { id: foreignContact }), 404);
    // The identity seam models a membership revoked after identity resolution.
    await fixture.owner`delete from organization_members where organization_id=${org} and profile_id=${member}`;
    const result = await request(actor());
    expect(result.reachedHandler).toBe(true);
    await expectNoOffers(result, 403);
    await expectNoOffers(await request({ user: actor().user }), 403);
    await expectNoOffers(await request({}), 401);
  });

  it('limits the platform-admin bypass to the resolved, available org outside simulation', async () => {
    await fixture.owner`update permission_rules set can_view=false,if_owner=true where org_id=${org} and role_key='staff'`;
    expect((await request(actor(admin, org, 'admin'))).response.status).toBe(200);
    snapshot = undefined;
    trace = [];
    await expectNoOffers(await request(actor(admin, org, 'admin'), { id: foreignContact }), 404);
    await expectNoOffers(
      await request(actor(admin, foreignOrg, 'admin'), { id: foreignContact }),
      403,
    );
    await fixture.owner`delete from org_apps where org_id=${org} and app='clinic'`;
    await expectNoOffers(await request(actor(admin, org, 'admin')), 404);
  });

  it('denies a platform admin simulating a CRM-only role before data is read', async () => {
    const result = await request(actor(admin, org, 'admin', adminSession));
    expect(result.locals.roleSimulation).toMatchObject({
      active: true,
      invalid: false,
      roleKey: 'viewer',
    });
    expect(result.locals.user?.role).toBe('user');
    expect(result.reachedHandler).toBe(false);
    await expectNoOffers(result, 403);
  });

  it('rechecks simulated grants after hook admission in the real snapshot', async () => {
    const owner = fixture.owner;
    await owner`update permission_rules set can_view=true where org_id=${org} and role_key='viewer' and module='pos'`;
    try {
      const result = await request(actor(admin, org, 'admin', adminSession), {
        afterGuards: async () => {
          await owner`update permission_rules set can_view=false where org_id=${org} and role_key='viewer' and module='pos'`;
        },
      });
      expect(result.reachedHandler).toBe(true);
      expect(result.locals.roleSimulation).toMatchObject({ active: true, invalid: false });
      await expectNoOffers(result, 403);
    } finally {
      await owner`update permission_rules set can_view=false where org_id=${org} and role_key='viewer' and module='pos'`;
    }
  });

  it('requires enabled modules and Clinic when app rows exist but allows a checked empty app list', async () => {
    const owner = fixture.owner;
    for (const module of ['crm', 'pos']) {
      await owner`insert into app_modules (org_id,module_id,enabled) values (${org},${module},false)`;
      await expectNoOffers(await request(actor()), 404);
      await owner`delete from app_modules where org_id=${org} and module_id=${module}`;
    }
    await warmLegacy(member, personalOrg);
    await expectNoOffers(await request(actor(member, personalOrg)), 404);
    await owner`delete from org_apps where org_id=${org} and app='clinic'`;
    await expectNoOffers(await request(actor()), 404);
    await owner`delete from org_apps where org_id=${org}`;
    const r = await request(actor(), { id: coldContact });
    expect(r.response.status).toBe(200);
    expect(await r.response.json()).toMatchObject({
      bought: [],
      suggestions: [],
      topSellers: [
        { productId: base, unitPrice: 25 },
        { productId: pair, unitPrice: 36 },
      ],
    });
  });
});
