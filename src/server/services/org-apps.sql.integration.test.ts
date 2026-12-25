import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import * as pgSchema from '@minion-stack/db/pg';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { invalidateTags, tags } from '@minion-stack/cache';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { orgApps } from '$server/db/pg-schema/org-apps';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import { validateMarkedLoopbackPostgres } from '../../../scripts/qc/loopback-postgres';
import { listOrgApps, setOrgApp } from './org-apps.service';
import { bootstrapOrganization } from './organization-bootstrap.service';
import { provisionOrganization } from './organization-provision.service';

const base = validateMarkedLoopbackPostgres(
  testDatabaseUrl(),
  process.env.REQUIRE_ORG_APPS_POSTGRES,
  'REQUIRE_ORG_APPS_POSTGRES',
);

// The migration hardcodes public. Use an owned child database so it can run
// verbatim against a before-state without changing the shared QA database.
const database = `qc_org_apps_${randomUUID().replaceAll('-', '')}`;
const child = new URL(base.href);
child.pathname = `/${database}`;
const options = { max: 1, prepare: false, onnotice: () => {} } as const;
const admin = postgres(base.href, options);
const fixture = postgres(child.href, options);
const migration = new URL(
  '../../../supabase/migrations/20261206160000_org_apps.sql',
  import.meta.url,
);
let created = false;

const f = vi.hoisted(() => ({
  client: vi.fn(),
  rpc: vi.fn(),
  env: { ORG_ROLE_TEMPLATES_ENABLED: 'true' },
}));
vi.mock('@minion-stack/cache', { spy: true });
vi.mock('$server/db/pg-pool', async (original) => ({
  ...(await original<typeof import('$server/db/pg-pool')>()),
  getPgClient: f.client,
}));
vi.mock('$env/dynamic/private', () => ({ env: f.env }));
vi.mock('$server/supabase', () => ({
  supabaseAdmin: () => {
    if (f.env.ORG_ROLE_TEMPLATES_ENABLED === 'true')
      throw Error('Qualified provisioning must not use PostgREST');
    return {
      from: (table: string) => {
        expect(table).toBe('organizations');
        return {
          select: () => ({
            eq: (column: string, slug: string) => ({
              maybeSingle: async () => {
                expect(column).toBe('slug');
                const [data] =
                  await fixture`select id, name, slug, role_model, hub_name from organizations where slug=${slug}`;
                return { data, error: null };
              },
            }),
          }),
        };
      },
    };
  },
}));
vi.mock('$server/db/client', () => ({ getDb: () => ({}) }));
vi.mock('$lib/server/workforce-fetch', () => ({
  workforceClientForOrg: async () => {
    if (f.env.ORG_ROLE_TEMPLATES_ENABLED === 'false')
      throw new Error('Fixture stops before external provisioning');
    return { companies: { get: async () => ({ name: 'Provisioned' }) } };
  },
}));
vi.mock('$server/services/gateway.pg.service', () => ({
  ensureDefaultGatewayForUser: async () => {},
  ensureOrgPrdGateway: async () => 'gateway-fixture',
}));
vi.mock('$server/services/gateway-jwt.service', () => ({
  issueGatewayJwt: async () => ({ token: 'fixture' }),
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  gatewayCallAsUser: f.rpc,
  resolveCredentialsForUser: async () => ({ url: 'https://gateway.invalid' }),
}));
vi.mock('$lib/gateway-browser-token', () => ({ browserSharedTokenOff: () => false }));
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    WebSocket: class extends EventEmitter {
      constructor() {
        super();
        queueMicrotask(() => this.emit('open'));
      }
      close() {}
    },
  };
});

const creator = randomUUID();
const business = randomUUID();
const personal = randomUUID();
const db = drizzle(fixture, { schema: pgSchema });
const ctx = (tenantId: string): CoreCtx => ({ db, tenantId, profileId: creator });

beforeAll(async () => {
  await admin`create database ${admin(database)} template template0`;
  created = true;
  // Exact columns reached by bootstrapOrganization; no external app or QA services.
  await fixture.unsafe(`
    create schema auth;
    create table auth.sessions(id uuid primary key default gen_random_uuid(),user_id uuid not null);
    create table public.profiles(id uuid primary key);
    create table public.organizations(id uuid primary key,name text not null,slug text unique,status text default 'active',hub_name text,role_model text default 'legacy',default_role_key text,kind text default 'business');
    create table public.org_roles(org_id text,key text,name text,rank int,source_role_key text,template_id text,template_version int,created_by text,primary key(org_id,key));
    create table public.permission_rules(org_id uuid,role_key text,module text,can_view bool,can_create bool,can_edit bool,can_delete bool,can_export bool,can_manage bool,if_owner bool,field_level int,unique(org_id,role_key,module));
    create table public.organization_members(organization_id uuid references organizations(id),profile_id uuid references profiles(id),role text,primary key(organization_id,profile_id));
    create table public.member_roles(org_id uuid references organizations(id),profile_id uuid references profiles(id),role_key text,granted_by uuid,primary key(org_id,profile_id,role_key));
    create table public.doc_audit_log(org_id text,ref_type text,ref_id uuid,actor_id uuid,op text,changes jsonb);
    create table public.sched_event_kinds(org_id text not null,name text not null,color text not null,position double precision not null,is_default boolean not null,unique(org_id,name));
    grant usage on schema public to app_ledger, service_role, anon, authenticated;
    grant select, insert on public.organizations to service_role;
  `);
  await fixture`insert into public.profiles (id) values (${creator})`;
  await fixture`insert into public.organizations (id, name, slug, kind)
    values (${business}, 'Old business', 'old-business', 'business'),
           (${personal}, 'Old personal', 'old-personal', 'personal')`;
  const body = await readFile(migration, 'utf8');
  await fixture.begin(async (tx) => {
    await tx.unsafe(body);
  });
  f.client.mockReturnValue(fixture);
});

afterAll(async () => {
  await fixture.end({ timeout: 5 });
  try {
    if (created) await admin`drop database ${admin(database)} with (force)`;
  } finally {
    await admin.end({ timeout: 5 });
  }
});

describe('organization apps on PostgreSQL', () => {
  it('backfills every preexisting org and preserves all rows when the exact migration is repeated', async () => {
    const rows = () =>
      fixture`select org_id, app, added_by, added_at::text from public.org_apps order by org_id, app`;
    const before = await rows();
    expect(before).toHaveLength(4);
    for (const orgId of [business, personal]) {
      expect(before.filter((row) => row.org_id === orgId)).toMatchObject([
        { app: 'clinic', added_by: null, added_at: expect.any(String) },
        { app: 'extras', added_by: null, added_at: expect.any(String) },
      ]);
    }
    const body = await readFile(migration, 'utf8');
    await fixture.begin(async (tx) => {
      await tx.unsafe(body);
    });
    expect(await rows()).toEqual(before);
  });

  it('restricts select, insert and delete to the app ledger organization scope', async () => {
    const [policy] =
      await fixture`select relrowsecurity and relforcerowsecurity as forced from pg_class where oid = 'public.org_apps'::regclass`;
    expect(policy.forced).toBe(true);
    const visibleApps = (tx: CoreTx) =>
      tx.select({ orgId: orgApps.orgId, app: orgApps.app }).from(orgApps).orderBy(orgApps.app);
    expect(await withOrgCore(ctx(business), visibleApps)).toEqual([
      { orgId: business, app: 'clinic' },
      { orgId: business, app: 'extras' },
    ]);
    expect(await withOrgCore(ctx(personal), visibleApps)).toEqual([
      { orgId: personal, app: 'clinic' },
      { orgId: personal, app: 'extras' },
    ]);
    const unscoped = await fixture.begin(async (tx) => {
      await tx`set local role app_ledger`;
      return tx`select * from public.org_apps`;
    });
    expect(unscoped).toEqual([]);
    await expect(
      withOrgCore(ctx(business), async (tx) => {
        await tx.insert(orgApps).values({ orgId: personal, app: 'not-allowed' });
      }),
    ).rejects.toThrow();
    await withOrgCore(ctx(business), async (tx) => {
      await tx.delete(orgApps).where(sql`org_id = ${personal}`);
    });
    expect(await listOrgApps(ctx(personal))).toEqual(expect.arrayContaining(['clinic', 'extras']));
    for (const role of ['anon', 'authenticated']) {
      const [grant] =
        await fixture`select has_table_privilege(${role}, 'public.org_apps', 'SELECT,INSERT,DELETE') as allowed`;
      expect(grant.allowed).toBe(false);
    }
  });

  it('seeds both apps for the legacy creator without changing its transaction scope', async () => {
    const id = randomUUID();
    await fixture.begin(async (tx) => {
      await tx`set local role service_role`;
      await tx`select set_config('app.current_org_id', ${business}, true)`;
      await tx`insert into public.organizations (id, name, slug) values (${id}, 'Legacy path', 'legacy-path')`;
      const [current] = await tx`select current_setting('app.current_org_id') as org`;
      expect(current.org).toBe(business);
    });
    expect(await listOrgApps(ctx(id))).toEqual(expect.arrayContaining(['clinic', 'extras']));
    await fixture`delete from public.organizations where id = ${id}`;
    expect(await fixture`select app from public.org_apps where org_id = ${id}`).toEqual([]);
  });

  it('seeds both apps on bootstrap and on provisioning including a successful retry', async () => {
    const bootstrapped = await bootstrapOrganization(
      { name: 'Bootstrap', slug: 'bootstrap', profileId: creator },
      fixture,
    );
    expect(await listOrgApps(ctx(bootstrapped.id))).toEqual(
      expect.arrayContaining(['clinic', 'extras']),
    );

    // Gateway, Workforce and relay boundaries are stubs. The organization insert,
    // trigger, member and role bootstrap, readiness SQL and retry are real.
    const provisionId = randomUUID();
    f.rpc.mockImplementation(async (method: string) =>
      method === 'shells.list'
        ? { shells: [{ orgId: provisionId, shellId: 'fixture-shell', isDefault: true }] }
        : { url: 'https://relay.invalid' },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok')),
    );
    try {
      const event = { locals: {} } as Parameters<typeof provisionOrganization>[0];
      const input = {
        name: 'Provisioned',
        profileId: creator,
        existingWorkforceCompanyId: provisionId,
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await provisionOrganization(event, input);
        expect(result, JSON.stringify(result.steps)).toMatchObject({
          ok: true,
          organization: { id: provisionId },
        });
        expect(
          await fixture`select app from public.org_apps where org_id = ${provisionId} order by app`,
        ).toEqual([{ app: 'clinic' }, { app: 'extras' }]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('adds and removes an app idempotently with attribution under the real write policies', async () => {
    const scope = ctx(personal);
    for (let attempt = 0; attempt < 2; attempt++) await setOrgApp(scope, 'fixture', true, creator);
    expect(
      await fixture`select added_by from public.org_apps where org_id = ${personal} and app = 'fixture'`,
    ).toEqual([{ added_by: creator }]);
    for (let attempt = 0; attempt < 2; attempt++) await setOrgApp(scope, 'fixture', false);
    expect(
      await fixture`select added_by from public.org_apps where org_id = ${personal} and app = 'fixture'`,
    ).toEqual([]);
  });

  for (const { label, role, self } of [
    {
      label: 'ends sessions when it repairs a different owner without an assignment',
      role: 'owner',
      self: false,
    },
    {
      label: 'preserves sessions when it promotes the acting administrator',
      role: 'member',
      self: true,
    },
  ]) {
    it(`legacy provisioning ${label}`, async () => {
      const orgId = randomUUID();
      const profileId = randomUUID();
      const actor = self ? profileId : creator;
      const name = self ? 'Legacy self' : 'Legacy repair';
      const slug = self ? 'legacy-self' : 'legacy-repair';
      await fixture`insert into profiles (id) values (${profileId})`;
      await fixture`insert into organizations (id, name, slug) values (${orgId}, ${name}, ${slug})`;
      await fixture`insert into organization_members (organization_id, profile_id, role) values (${orgId}, ${profileId}, ${role})`;
      await fixture`insert into auth.sessions(user_id) values (${profileId}), (${profileId})`;

      const event = { locals: { user: { supabaseId: actor } } } as Parameters<
        typeof provisionOrganization
      >[0];
      f.env.ORG_ROLE_TEMPLATES_ENABLED = 'false';
      try {
        vi.mocked(invalidateTags).mockClear();
        const result = await provisionOrganization(event, { name, profileId });
        expect(result.steps, JSON.stringify(result.steps)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: 'membership', status: 'complete' }),
            expect.objectContaining({ id: 'rbac', status: 'complete' }),
            expect.objectContaining({
              id: 'workforce',
              status: 'failed',
              detail: 'Fixture stops before external provisioning',
            }),
          ]),
        );
        expect(
          await fixture`select role from organization_members where organization_id=${orgId} and profile_id=${profileId}`,
        ).toEqual([{ role: 'owner' }]);
        expect(
          await fixture`select role_key, granted_by from member_roles where org_id=${orgId} and profile_id=${profileId}`,
        ).toEqual([{ role_key: 'owner', granted_by: profileId }]);
        expect(await fixture`select id from auth.sessions where user_id=${profileId}`).toHaveLength(
          self ? 2 : 0,
        );
        if (self)
          expect(invalidateTags).toHaveBeenCalledExactlyOnceWith(tags.tenantDomain(orgId, 'rbac'));
      } finally {
        f.env.ORG_ROLE_TEMPLATES_ENABLED = 'true';
      }
    });
  }
});
