import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDisposablePostgres } from '../../../scripts/qc/disposable-postgres';
import type { CoreCtx } from '$server/auth/core-ctx';
vi.mock('@minion-stack/cache', () => ({
  configureCache: () => {},
  createBackend: () => ({}),
  cached: (_k: unknown, _o: unknown, f: () => unknown) => f(),
  keys: { hub: () => '' },
  tags: { tenantDomain: () => [] },
  invalidateTags: async () => {},
}));
vi.mock('$server/db/pg-client', () => ({
  getOrgTransactionDb: (db: unknown) => db,
  getCoreDb: () => {
    throw new Error('No unscoped application pool in native test');
  },
}));
vi.mock('./rbac.service', async (load) => ({
  ...(await load<typeof import('./rbac.service')>()),
  // Deliberately stale cache: the production reader must narrow these using fresh authority.
  listOrgCapabilityKeys: async () => ['stock:view', 'stock:edit', 'stock:manage'],
}));
import {
  createCountSchedule,
  reconcilePhysicalCounts,
  confirmPhysicalCount,
  getCountOccurrence,
} from './stock-physical-counts';
import { listFeed, unreadCount } from './inbox/inbox.service';
const migration = (name: string) =>
  readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), 'utf8');
let fixture: Awaited<ReturnType<typeof openDisposablePostgres>>;
let owner: postgres.Sql;
let childName: string;
let childUrl: string;
let client: postgres.Sql;
let db: ReturnType<typeof drizzle>;
const org = randomUUID(),
  other = randomUUID(),
  person = randomUUID(),
  second = randomUUID(),
  wh = randomUUID(),
  otherWh = randomUUID(),
  item = randomUUID(),
  otherItem = randomUUID();
const ctx = (tenantId = org, profileId = person) =>
  ({ tenantId, profileId, db }) as unknown as CoreCtx;
const at = new Date('2026-12-01T10:00:00Z');
const plan = (over: Record<string, unknown> = {}) => ({
  name: 'Synthetic periodic count',
  warehouseId: wh,
  itemIds: [item],
  intervalDays: 7,
  firstDueAt: at.toISOString(),
  ...over,
});
async function observe(id: string, quantity = '9') {
  return confirmPhysicalCount(
    ctx(),
    id,
    {
      revision: 1,
      entries: [{ itemId: item, quantity }],
      observedAt: new Date(at.getTime() + 1000).toISOString(),
      confirm: true,
    },
    new Date(at.getTime() + 2000),
  );
}
beforeAll(async () => {
  fixture = await openDisposablePostgres();
  childName = `minion_qc_stock_count_${randomUUID().replace(/-/g, '')}`;
  await fixture.owner.unsafe(`create database ${childName}`);
  await fixture.owner.unsafe(`comment on database ${childName} is 'minion-360-disposable:v1'`);
  const url = new URL(process.env.MINION_QC_DATABASE_URL!);
  url.pathname = '/' + childName;
  childUrl = url.href;
  owner = postgres(childUrl, { max: 1, prepare: false });
  // This fixture database is independently owned, marked and loopback-only; no shared QA tables.
  await owner.unsafe(`
    do $$ begin if not exists(select 1 from pg_roles where rolname='app_ledger') then create role app_ledger nologin noinherit nosuperuser nobypassrls;end if;end $$;
    grant usage on schema public to app_ledger;
    create table organizations(id uuid primary key,status text,role_model text,default_role_key text);
    create table profiles(id uuid primary key,deletion_pending boolean default false);
    create table organization_members(organization_id uuid,profile_id uuid,role text);
    create table member_roles(org_id uuid,profile_id uuid,role_key text);
    create table org_roles(org_id text,key text);
    create table permission_rules(org_id uuid,role_key text,module text,can_view boolean,can_create boolean,can_edit boolean,can_delete boolean,can_export boolean,can_manage boolean,if_owner boolean,field_level integer);
    create table app_modules(org_id text,module_id text,enabled boolean,primary key(org_id,module_id));
    create table stk_warehouses(id uuid primary key,org_id text,name text,archived_at timestamptz,unique(org_id,id));
    create table stk_items(id uuid primary key,org_id text,name text,uom text,is_stock_item boolean default true,archived_at timestamptz);
    create table stk_bins(org_id text,item_id uuid,warehouse_id uuid,qty numeric,primary key(org_id,item_id,warehouse_id));
    grant select on app_modules,stk_warehouses,stk_items,stk_bins to app_ledger;
  `);
  await owner.unsafe(migration('20261116190000_operator_authority_bridge.sql'));
  await owner.unsafe(migration('20261011100000_app_notifications.sql'));
  await owner.unsafe(migration('20261230230000_stock_periodic_observations.sql'));
  await owner`insert into organizations values (${org},'active','legacy',null),(${other},'active','legacy',null)`;
  await owner`insert into profiles(id) values(${person}),(${second})`;
  await owner`insert into organization_members values(${org},${person},'owner'),(${org},${second},'owner'),(${other},${person},'owner')`;
  await owner`insert into stk_warehouses values(${wh},${org},'Synthetic A',null),(${otherWh},${other},'Synthetic B',null)`;
  await owner`insert into stk_items(id,org_id,name,uom) values(${item},${org},'Synthetic item A','unit'),(${otherItem},${other},'Synthetic item B','unit')`;
  await owner`insert into stk_bins values(${org},${item},${wh},10)`;
  client = postgres(childUrl, { max: 5, prepare: false });
  db = drizzle(client);
}, 30000);
afterAll(async () => {
  await client?.end();
  await owner?.end();
  if (childName) await fixture.owner.unsafe(`drop database if exists ${childName} with (force)`);
  await fixture?.close();
});

describe('periodic physical counts against native PostgreSQL', () => {
  it('concurrent and duplicate ticks create one occurrence and one shared notice', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await Promise.all([reconcilePhysicalCounts(ctx(), at), reconcilePhysicalCounts(ctx(), at)]);
    await reconcilePhysicalCounts(ctx(), new Date(at.getTime() + 86400000));
    const rows = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    expect(rows).toHaveLength(1);
    expect(
      await owner`select id from app_notifications where subject_id=${rows[0].id}`,
    ).toHaveLength(1);
    expect(
      (await listFeed(ctx())).items.some((i) => i.href === `/stock/counts/${rows[0].id}`),
    ).toBe(true);
  });
  it('movement during counting is retained and explicit confirmation resolves all readers without posting', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [o] = await owner`select * from stk_count_occurrences where schedule_id=${p.id}`;
    expect(o.lines[0].systemQty).toBe('10');
    await owner`update stk_bins set qty=qty-2 where org_id=${org}`;
    const result = await observe(o.id);
    expect(result.lines[0].countedQty).toBe('9');
    expect(result.lines[0].systemQty).toBe('10');
    expect((await owner`select qty from stk_bins where org_id=${org}`)[0].qty).toBe('8');
    expect((await listFeed(ctx())).items.some((i) => i.href === `/stock/counts/${o.id}`)).toBe(
      false,
    );
    expect(
      (await listFeed(ctx(org, second))).items.some((i) => i.href === `/stock/counts/${o.id}`),
    ).toBe(false);
    expect(
      (await owner`select resolved_at from app_notifications where subject_id=${o.id}`)[0]
        .resolved_at,
    ).not.toBeNull();
    expect(
      (
        await owner`select next_due_at from stk_count_schedules where id=${p.id}`
      )[0].next_due_at.toISOString(),
    ).toBe('2026-12-08T10:00:00.000Z');
  });
  it('an exact confirmation retry returns its immutable receipt while a changed retry conflicts', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [o] = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    const first = await observe(o.id);
    const retry = await observe(o.id);
    expect(retry.confirmed_at).toEqual(first.confirmed_at);
    await expect(observe(o.id, '8')).rejects.toMatchObject({ status: 409 });
    await expect(
      owner`update stk_count_occurrences set revision=99 where id=${o.id}`,
    ).rejects.toThrow('confirmed_count_immutable');
  });
  it('competing confirmation and tick cannot reopen the notice', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [o] = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    const results = await Promise.allSettled([
      observe(o.id),
      observe(o.id, '7'),
      reconcilePhysicalCounts(ctx(), at),
    ]);
    expect(results.slice(0, 2).filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (await owner`select resolved_at from app_notifications where subject_id=${o.id}`)[0]
        .resolved_at,
    ).not.toBeNull();
  });
  it('Stock Off hides the feed and badge and restore reuses the same overdue occurrence', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [o] = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    const before = await unreadCount(ctx());
    expect(before).toBeGreaterThan(0);
    await owner`insert into app_modules values(${org},'stock',false)`;
    expect((await listFeed(ctx())).items).toHaveLength(0);
    expect(await unreadCount(ctx())).toBe(0);
    await expect(observe(o.id)).rejects.toThrow();
    expect(await reconcilePhysicalCounts(ctx(), new Date('2026-12-29Z'))).toBe(0);
    await owner`update app_modules set enabled=true where org_id=${org}`;
    await reconcilePhysicalCounts(ctx(), new Date('2026-12-29Z'));
    expect(await owner`select id from stk_count_occurrences where schedule_id=${p.id}`).toEqual([
      { id: o.id },
    ]);
    expect(await unreadCount(ctx())).toBe(before);
  });
  it('current role removal suppresses notices despite a stale capability cache and restore admits them', async () => {
    expect(await unreadCount(ctx())).toBeGreaterThan(0);
    await owner`update organization_members set role='member' where organization_id=${org} and profile_id=${person}`;
    await owner`insert into member_roles values(${org},${person},'viewer')`;
    expect(await unreadCount(ctx())).toBe(0);
    const [open] =
      await owner`select id from stk_count_occurrences where org_id=${org} and confirmed_at is null limit 1`;
    await expect(observe(open.id)).rejects.toMatchObject({ status: 403 });
    await owner`update member_roles set role_key='staff' where org_id=${org} and profile_id=${person}`;
    expect(await unreadCount(ctx())).toBeGreaterThan(0);
    await expect(createCountSchedule(ctx(), plan())).rejects.toMatchObject({ status: 403 });
    expect((await observe(open.id)).confirmed_by).toBe(person);
    await owner`delete from member_roles where org_id=${org} and profile_id=${person}`;
    await owner`update organization_members set role='owner' where organization_id=${org} and profile_id=${person}`;
    expect(await unreadCount(ctx())).toBeGreaterThan(0);
  });
  it('another organization cannot query, confirm, select or project the count', async () => {
    const [o] = await owner`select id from stk_count_occurrences where org_id=${org} limit 1`;
    await expect(getCountOccurrence(ctx(other), o.id)).rejects.toMatchObject({ status: 404 });
    await expect(
      confirmPhysicalCount(ctx(other), o.id, {
        revision: 1,
        entries: [{ itemId: item, quantity: '1' }],
        observedAt: at.toISOString(),
        confirm: true,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      createCountSchedule(ctx(other), plan({ warehouseId: otherWh })),
    ).rejects.toMatchObject({ status: 400 });
    expect((await listFeed(ctx(other))).items).toHaveLength(0);
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('role','app_ledger',true),set_config('app.current_org_id',${other},true)`,
      );
      expect(
        await tx.execute(sql`select id from stk_count_occurrences where org_id=${org}`),
      ).toHaveLength(0);
    });
  });
});
