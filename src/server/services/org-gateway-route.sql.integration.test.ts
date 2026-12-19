import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import * as pgSchema from '@minion-stack/db/pg';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import { validateMarkedLoopbackPostgres } from '../../../scripts/qc/loopback-postgres';
import {
  ensureDefaultGatewayForUser,
  ensureOrgPrdGateway,
  listGatewayHostsForUser,
} from './gateway.pg.service';

const base = validateMarkedLoopbackPostgres(
  testDatabaseUrl(),
  process.env.REQUIRE_QA_NATIVE_POSTGRES,
  'REQUIRE_QA_NATIVE_POSTGRES',
);

// Owned child database: the channel migration runs verbatim against the
// pre-channel gateway table, without touching the shared QA database.
const database = `qc_org_gw_${randomUUID().replaceAll('-', '')}`;
const child = new URL(base.href);
child.pathname = `/${database}`;
const options = { max: 1, prepare: false, onnotice: () => {} } as const;
const admin = postgres(base.href, options);
const fixture = postgres(child.href, options);
const migration = new URL(
  '../../../supabase/migrations/20260719210000_gateway_channel_lease.sql',
  import.meta.url,
);
let created = false;

const f = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => f.db }));

const shared = randomUUID(); // MINION: owns the shared netcup-prd pool row
const faces = randomUUID(); // another org with its own, newer prd row
const owner = randomUUID();
const member = randomUUID();
const SHARED_URL = 'wss://netcup.example.test';

const orgRows = (orgId: string) =>
  fixture`select id, name, url, token_ciphertext, token_iv, auth_mode, channel
            from public.gateway where org_id = ${orgId}`;
const links = (profileId: string) =>
  fixture`select ug.gateway_id, ug.is_default, g.org_id
            from public.user_gateway ug join public.gateway g on g.id = ug.gateway_id
           where ug.profile_id = ${profileId}`;

/** The provisioning 'gateway' step: the org's own row, then the user's route. */
async function gatewayStep(profileId: string, orgId: string) {
  expect(await ensureOrgPrdGateway(orgId)).toEqual(expect.any(String));
  await ensureDefaultGatewayForUser(profileId, orgId);
}

beforeAll(async () => {
  await admin`create database ${admin(database)} template template0`;
  created = true;
  // Exact pre-channel columns of public.gateway / public.user_gateway in production.
  await fixture.unsafe(`
    create table public.profiles(id uuid primary key);
    create table public.gateway(
      id uuid primary key default gen_random_uuid(), legacy_server_id text, org_id uuid,
      name text not null, url text not null,
      token_ciphertext text not null default '', token_iv text not null default '',
      auth_mode text not null default 'token', last_connected_at timestamptz,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now());
    create unique index gateway_uniq_url on public.gateway(url);
    create table public.user_gateway(
      profile_id uuid not null references public.profiles(id) on delete cascade,
      gateway_id uuid not null references public.gateway(id) on delete cascade,
      is_default boolean not null default false,
      created_at timestamptz not null default now(),
      primary key (profile_id, gateway_id));
  `);
  await fixture.begin(async (tx) => {
    await tx.unsafe(await readFile(migration, 'utf8'));
  });
  await fixture`insert into public.profiles (id) values (${owner}), (${member})`;
  await fixture`insert into public.gateway (org_id, name, url, token_ciphertext, token_iv, created_at)
    values (${shared}, 'netcup-prd', ${SHARED_URL}, 'sealed-shared', 'iv-shared', now() - interval '2 days'),
           (${faces}, 'netcup-faces-prd', 'wss://netcup.example.test:10000', 'sealed-faces', '', now() - interval '1 day')`;
  await fixture`insert into public.gateway (org_id, name, url, channel, token_ciphertext, token_iv)
    values (${shared}, 'protopi-dev', 'wss://protopi.example.test', 'dev', 'sealed-dev', 'iv-dev')`;
  // The owner already has a default route in the shared org.
  await fixture`insert into public.user_gateway (profile_id, gateway_id, is_default)
    select ${owner}, id, true from public.gateway where org_id = ${shared} and channel = 'prd'`;
  f.db = drizzle(fixture, { schema: pgSchema });
});

afterAll(async () => {
  await fixture.end({ timeout: 5 });
  try {
    if (created) await admin`drop database ${admin(database)} with (force)`;
  } finally {
    await admin.end({ timeout: 5 });
  }
});

describe('org gateway route on PostgreSQL', () => {
  it('never links a user to another org row when the org has no gateway', async () => {
    const orgId = randomUUID();
    await ensureDefaultGatewayForUser(member, orgId);
    expect(await links(member)).toEqual([]);
  });

  it('a freshly provisioned org lists its own prd host to the provisioning user', async () => {
    const orgId = randomUUID();
    await gatewayStep(member, orgId);

    const hosts = await listGatewayHostsForUser(member, false, orgId);
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({ orgId, channel: 'prd', url: SHARED_URL, name: 'netcup-prd' });
    // Sealed token copied as-is from the shared pool row, never re-sealed.
    expect(await orgRows(orgId)).toMatchObject([
      {
        token_ciphertext: 'sealed-shared',
        token_iv: 'iv-shared',
        auth_mode: 'token',
        channel: 'prd',
      },
    ]);
    expect(await links(member)).toMatchObject([{ org_id: orgId, is_default: true }]);
  });

  it('keeps an existing default elsewhere and links the new org as non-default', async () => {
    const orgId = randomUUID();
    await gatewayStep(owner, orgId);
    const rows = await links(owner);
    expect(rows.filter((r) => r.is_default)).toMatchObject([{ org_id: shared }]);
    expect(rows.filter((r) => r.org_id === orgId)).toMatchObject([{ is_default: false }]);
    expect(await listGatewayHostsForUser(owner, false, orgId)).toHaveLength(1);
  });

  it('is idempotent across overlapping and repeated retries', async () => {
    const orgId = randomUUID();
    const profile = randomUUID();
    await fixture`insert into public.profiles (id) values (${profile})`;
    await Promise.all([gatewayStep(profile, orgId), gatewayStep(profile, orgId)]);
    await gatewayStep(profile, orgId);
    expect(await orgRows(orgId)).toHaveLength(1);
    expect(await links(profile)).toMatchObject([{ org_id: orgId, is_default: true }]);
  });

  it('leaves an org that already has a prd row alone', async () => {
    const before = await orgRows(faces);
    expect(await ensureOrgPrdGateway(faces)).toBe(before[0].id);
    expect(await orgRows(faces)).toEqual(before);
  });
});
