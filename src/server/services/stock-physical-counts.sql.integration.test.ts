import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
vi.mock('$server/db/pg-client', async (load) => ({
  serializeRawDates: (await load<typeof import('$server/db/pg-client')>()).serializeRawDates,
  getOrgTransactionDb: (db: unknown) => db,
  getCoreDb: () => {
    throw new Error('No unscoped application pool in native test');
  },
}));
const cache = vi.hoisted(() => ({ stockKeys: ['stock:view', 'stock:edit', 'stock:manage'] }));
vi.mock('./rbac.service', async (load) => ({
  ...(await load<typeof import('./rbac.service')>()),
  // Deliberately stale cache: the production reader must narrow these using fresh authority.
  listOrgCapabilityKeys: async () => cache.stockKeys,
}));
import {
  createCountSchedule,
  updateCountSchedule,
  reconcilePhysicalCounts,
  confirmPhysicalCount,
  getCountOccurrence,
  listCountOccurrences,
  listCountSchedules,
} from './stock-physical-counts';
import { dismiss, listFeed, markRead, readAll, unreadCount } from './inbox/inbox.service';
import { serializeRawDates } from '$server/db/pg-client';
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
/** Runs `work` while another transaction holds the two locks every Stock write takes. */
async function whileStockLocksHeld<T>(what: string, work: () => Promise<T>): Promise<T> {
  return owner.begin(async (held) => {
    await held`select pg_advisory_xact_lock(hashtextextended('minion:stock-write:v1:' || ${org}::text, 0)),
      pg_advisory_xact_lock(hashtextextended(${org}::text, 112))`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} waited for a lock`)), 2500);
    });
    try {
      return await Promise.race([work(), waited]);
    } finally {
      clearTimeout(timer);
    }
  }) as Promise<T>;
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
  serializeRawDates(client);
}, 30000);
beforeEach(async () => {
  cache.stockKeys = ['stock:view', 'stock:edit', 'stock:manage'];
  // Fixture-owner reset only; app_ledger has no TRUNCATE grant and confirmed receipts remain immutable.
  await owner.unsafe(
    'truncate stk_count_occurrences,stk_count_schedules,app_notification_reads,app_notifications',
  );
  await owner`delete from app_modules`;
  await owner`delete from member_roles`;
  await owner`update organization_members set role='owner'`;
  await owner`update stk_bins set qty=10`;
  await owner`update stk_items set archived_at=null`;
  await owner`update stk_warehouses set archived_at=null`;
});
afterAll(async () => {
  await client?.end();
  await owner?.end();
  if (childName) await fixture.owner.unsafe(`drop database if exists ${childName} with (force)`);
  await fixture?.close();
});

describe('periodic physical counts against native PostgreSQL', () => {
  it('a failed core projection rolls back and retry creates one occurrence and notice', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await owner.unsafe(`create function qc_fail_count_notice() returns trigger language plpgsql as $$begin raise exception 'synthetic_projection_unavailable';end;$$;
      create trigger qc_fail_count_notice before insert on app_notifications for each row execute function qc_fail_count_notice()`);
    try {
      await expect(reconcilePhysicalCounts(ctx(), at)).rejects.toThrow();
      expect(
        await owner`select id from stk_count_occurrences where schedule_id=${p.id}`,
      ).toHaveLength(0);
      expect(await owner`select id from app_notifications`).toHaveLength(0);
      expect(
        (await owner`select next_due_at from stk_count_schedules where id=${p.id}`)[0].next_due_at,
      ).toEqual(at);
      expect((await owner`select qty from stk_bins where org_id=${org}`)[0].qty).toBe('10');
    } finally {
      await owner.unsafe(
        'drop trigger qc_fail_count_notice on app_notifications;drop function qc_fail_count_notice()',
      );
    }
    expect(await reconcilePhysicalCounts(ctx(), at)).toBe(1);
    expect(await reconcilePhysicalCounts(ctx(), at)).toBe(0);
    expect(
      await owner`select id from stk_count_occurrences where schedule_id=${p.id}`,
    ).toHaveLength(1);
    expect(await owner`select id from app_notifications`).toHaveLength(1);
    const [opened] = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    await owner.unsafe(`create function qc_fail_count_resolution() returns trigger language plpgsql as $$begin raise exception 'synthetic_resolution_unavailable';end;$$;
      create trigger qc_fail_count_resolution before update on app_notifications for each row execute function qc_fail_count_resolution()`);
    try {
      await expect(observe(opened.id)).rejects.toThrow();
      expect((await getCountOccurrence(ctx(), opened.id)).confirmed_at).toBeNull();
      expect(
        (await owner`select next_due_at from stk_count_schedules where id=${p.id}`)[0].next_due_at,
      ).toEqual(at);
      expect((await owner`select resolved_at from app_notifications`)[0].resolved_at).toBeNull();
    } finally {
      await owner.unsafe(
        'drop trigger qc_fail_count_resolution on app_notifications;drop function qc_fail_count_resolution()',
      );
    }
    expect((await observe(opened.id)).confirmed_by).toBe(person);
    expect((await owner`select resolved_at from app_notifications`)[0].resolved_at).not.toBeNull();
  });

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
  it('schedule updates affect future occurrences and never replace the open selection', async () => {
    const laterItem = randomUUID();
    await owner`insert into stk_items(id,org_id,name,uom) values(${laterItem},${org},'Synthetic later selection','unit')`;
    const p = await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [opened] =
      await owner`select id,lines from stk_count_occurrences where schedule_id=${p.id}`;
    await updateCountSchedule(
      ctx(),
      p.id,
      plan({ itemIds: [laterItem], intervalDays: 3, firstDueAt: '2027-01-01T00:00:00Z' }),
    );
    await reconcilePhysicalCounts(ctx(), new Date('2026-12-02Z'));
    const [unchanged] =
      await owner`select id,lines from stk_count_occurrences where schedule_id=${p.id}`;
    expect(unchanged).toEqual(opened);
    await observe(opened.id);
    await reconcilePhysicalCounts(ctx(), new Date('2026-12-04T10:00:00Z'));
    const rows =
      await owner`select id,lines from stk_count_occurrences where schedule_id=${p.id} and confirmed_at is null`;
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(opened.id);
    expect(rows[0].lines[0].itemId).toBe(laterItem);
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
    await expect(observe(o.id)).rejects.toMatchObject({ status: 404 });
    expect(await reconcilePhysicalCounts(ctx(), new Date('2026-12-29Z'))).toBe(0);
    await owner`update app_modules set enabled=true where org_id=${org}`;
    await reconcilePhysicalCounts(ctx(), new Date('2026-12-29Z'));
    expect(await owner`select id from stk_count_occurrences where schedule_id=${p.id}`).toEqual([
      { id: o.id },
    ]);
    expect(await unreadCount(ctx())).toBe(before);
  });
  it('current role removal suppresses notices despite a stale capability cache and restore admits them', async () => {
    await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    expect(await unreadCount(ctx())).toBeGreaterThan(0);
    await owner`update organization_members set role='member' where organization_id=${org} and profile_id=${person}`;
    await owner`insert into member_roles values(${org},${person},'viewer')`;
    expect(await unreadCount(ctx())).toBe(0);
    const [open] =
      await owner`select id from stk_count_occurrences where org_id=${org} and confirmed_at is null order by opened_at,id limit 1`;
    await expect(observe(open.id)).rejects.toMatchObject({ status: 403 });
    cache.stockKeys = []; // A stale denied cache must not suppress a fresh role grant.
    await owner`update member_roles set role_key='staff' where org_id=${org} and profile_id=${person}`;
    expect(await unreadCount(ctx())).toBeGreaterThan(0);
    await expect(createCountSchedule(ctx(), plan())).rejects.toMatchObject({ status: 403 });
    expect((await observe(open.id)).confirmed_by).toBe(person);
    await owner`delete from member_roles where org_id=${org} and profile_id=${person}`;
    await owner`update organization_members set role='owner' where organization_id=${org} and profile_id=${person}`;
    expect(await unreadCount(ctx())).toBe(0);
    expect(await unreadCount(ctx(org, second))).toBe(0);
  });
  it('feed reads return while another transaction holds the Stock write and authority locks', async () => {
    await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [badge, feed] = await whileStockLocksHeld('feed read', () =>
      Promise.all([unreadCount(ctx()), listFeed(ctx())]),
    );
    expect(feed.items.some((i) => i.kind === 'stock.physical_count.due')).toBe(true);
    // The badge and the list agree for a reader with Stock access.
    expect(feed.items.filter((i) => !i.readAt)).toHaveLength(badge);
  });
  it('count page reads and a tick with nothing due return while another transaction holds the Stock write and authority locks', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [o] = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    await observe(o.id); // the next count is due a week on, so nothing is due at `at`
    const [detail, schedules, occurrences, opened] = await whileStockLocksHeld('count read', () =>
      Promise.all([
        getCountOccurrence(ctx(), o.id),
        listCountSchedules(ctx()),
        listCountOccurrences(ctx()),
        reconcilePhysicalCounts(ctx(), at),
      ]),
    );
    expect(detail.id).toBe(o.id);
    expect(schedules.map((row) => row.id)).toEqual([p.id]);
    expect(occurrences.map((row) => row.id)).toEqual([o.id]);
    expect(opened).toBe(0);
    // Reads keep the access check: no membership is refused, Stock Off is not found.
    await expect(listCountSchedules(ctx(org, randomUUID()))).rejects.toMatchObject({ status: 403 });
    await owner`insert into app_modules values(${org},'stock',false)`;
    await expect(getCountOccurrence(ctx(), o.id)).rejects.toMatchObject({ status: 404 });
  });
  it('a tick takes no Stock gate while a count is merely open', async () => {
    const p = await createCountSchedule(ctx(), plan());
    expect(await reconcilePhysicalCounts(ctx(), at)).toBe(1);
    const later = new Date(at.getTime() + 86400000);
    expect(await whileStockLocksHeld('tick', () => reconcilePhysicalCounts(ctx(), later))).toBe(0);
    // The open count and its notice are untouched, and a confirmation still closes the notice.
    const [o] = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    expect(await owner`select id from app_notifications where subject_id=${o.id}`).toHaveLength(1);
    await observe(o.id);
    expect(await reconcilePhysicalCounts(ctx(), later)).toBe(0);
    expect(
      (await owner`select resolved_at from app_notifications where subject_id=${o.id}`)[0]
        .resolved_at,
    ).not.toBeNull();
  });
  it('an item archived after scheduling leaves the count and the remaining items still open', async () => {
    const kept = randomUUID();
    await owner`insert into stk_items(id,org_id,name,uom) values(${kept},${org},'Synthetic kept item','unit')`;
    const p = await createCountSchedule(ctx(), plan({ itemIds: [item, kept] }));
    await owner`update stk_items set archived_at=now() where id=${item}`;
    expect(await reconcilePhysicalCounts(ctx(), at)).toBe(1);
    const [o] = await owner`select lines from stk_count_occurrences where schedule_id=${p.id}`;
    expect(o.lines.map((line: { itemId: string }) => line.itemId)).toEqual([kept]);
  });
  it('a reader without membership gets the feed without count rows and never an error', async () => {
    await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const stranger = randomUUID();
    await owner`insert into profiles(id) values(${stranger})`;
    await owner`insert into app_notifications(scope,org_id,kind,title) values('org',${org},'synthetic.note','Synthetic note')`;
    const [count] =
      await owner`select id from app_notifications where org_id=${org} and kind='stock.physical_count.due'`;
    const reader = ctx(org, stranger);
    const feed = await listFeed(reader);
    expect(feed.items.map((i) => i.kind)).toEqual(['synthetic.note']);
    // The badge and the list agree without Stock access too.
    expect(await unreadCount(reader)).toBe(1);
    await expect(markRead(reader, count.id)).rejects.toMatchObject({ status: 404 });
    await expect(dismiss(reader, count.id)).rejects.toMatchObject({ status: 404 });
    expect(await readAll(reader)).toBe(1);
    expect(await unreadCount(reader)).toBe(0);
    // A member with Stock access still sees the count row next to the ordinary one.
    const own = await listFeed(ctx());
    expect(own.items.map((i) => i.kind).sort()).toEqual([
      'stock.physical_count.due',
      'synthetic.note',
    ]);
    expect(await unreadCount(ctx())).toBe(2);
  });
  it('another organization cannot query, confirm, select or project the count', async () => {
    await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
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
    const [notice] = await owner`select id from app_notifications where org_id=${org}`;
    await expect(markRead(ctx(other), notice.id)).rejects.toMatchObject({ status: 404 });
    await expect(createCountSchedule(ctx(), plan({ warehouseId: otherWh }))).rejects.toMatchObject({
      status: 404,
    });
    await expect(createCountSchedule(ctx(), plan({ itemIds: [item, item] }))).rejects.toMatchObject(
      { status: 400 },
    );
    await owner`update stk_items set archived_at=now() where id=${item}`;
    await expect(createCountSchedule(ctx(), plan())).rejects.toMatchObject({ status: 400 });
    await owner`update stk_items set archived_at=null where id=${item}`;
    await owner`update stk_warehouses set archived_at=now() where id=${wh}`;
    await expect(createCountSchedule(ctx(), plan())).rejects.toMatchObject({ status: 404 });
    await owner`update stk_warehouses set archived_at=null where id=${wh}`;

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

describe('historical due-time reschedule', () => {
  it('refuses a confirmed due instant without changing history or blocking another schedule', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [o] = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    await observe(o.id);
    const before = await owner`select * from stk_count_occurrences where id=${o.id}`;
    const notices = await owner`select * from app_notifications order by id`;
    const bins = await owner`select * from stk_bins order by org_id,item_id,warehouse_id`;
    const [schedule] = await owner`select * from stk_count_schedules where id=${p.id}`;
    for (let retry = 0; retry < 2; retry++) {
      await expect(
        updateCountSchedule(ctx(), p.id, plan({ name: 'Rejected edit', intervalDays: 3 })),
      ).rejects.toMatchObject({
        status: 409,
        body: { message: 'Count due time already confirmed; choose another due time' },
      });
    }
    expect(await owner`select * from stk_count_schedules where id=${p.id}`).toEqual([schedule]);
    const distinct = await createCountSchedule(ctx(), plan({ name: 'Distinct obligation' }));
    const now = new Date(at.getTime() + 86400000);
    const race = await Promise.allSettled([
      updateCountSchedule(ctx(), p.id, plan()),
      reconcilePhysicalCounts(ctx(), now),
      reconcilePhysicalCounts(ctx(), now),
    ]);
    expect(race[0]).toMatchObject({ status: 'rejected', reason: { status: 409 } });
    expect(race.slice(1)).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
    expect(
      race
        .slice(1)
        .map((r) => (r.status === 'fulfilled' ? r.value : -1))
        .sort(),
    ).toEqual([0, 1]);
    expect(await reconcilePhysicalCounts(ctx(), now)).toBe(0);
    expect(await owner`select * from stk_count_occurrences where id=${o.id}`).toEqual(before);
    expect(await owner`select * from app_notifications where id=${notices[0].id}`).toEqual(notices);
    expect(
      await owner`select id from stk_count_occurrences where schedule_id=${distinct.id}`,
    ).toHaveLength(1);
    expect(await owner`select * from stk_bins order by org_id,item_id,warehouse_id`).toEqual(bins);
  });
  it('admits a distinct instant and repeated edits without merging a new obligation into history', async () => {
    const p = await createCountSchedule(ctx(), plan());
    await reconcilePhysicalCounts(ctx(), at);
    const [old] = await owner`select id from stk_count_occurrences where schedule_id=${p.id}`;
    await observe(old.id);
    const before = await owner`select * from stk_count_occurrences where id=${old.id}`;
    const next = new Date(at.getTime() + 86400000);
    for (let i = 0; i < 2; i++)
      await updateCountSchedule(ctx(), p.id, plan({ firstDueAt: next.toISOString() }));
    const ticks = await Promise.all([
      reconcilePhysicalCounts(ctx(), next),
      reconcilePhysicalCounts(ctx(), next),
    ]);
    expect(ticks.sort()).toEqual([0, 1]);
    const [open] =
      await owner`select * from stk_count_occurrences where schedule_id=${p.id} and confirmed_at is null`;
    expect(open.id).not.toBe(old.id);
    expect(open.due_at).toEqual(next);
    // A historical firstDueAt is irrelevant while open: retain this obligation and apply future config.
    await updateCountSchedule(ctx(), p.id, plan({ intervalDays: 3 }));
    expect(await reconcilePhysicalCounts(ctx(), next)).toBe(0);
    expect(await owner`select * from stk_count_occurrences where id=${old.id}`).toEqual(before);
    expect(await owner`select * from stk_count_occurrences where id=${open.id}`).toEqual([open]);
    const receipt = await confirmPhysicalCount(
      ctx(),
      open.id,
      {
        revision: 1,
        entries: [{ itemId: item, quantity: '9' }],
        observedAt: new Date(next.getTime() + 1000).toISOString(),
        confirm: true,
      },
      new Date(next.getTime() + 2000),
    );
    expect(receipt.confirmed_at).not.toBeNull();
    expect(
      (await owner`select next_due_at from stk_count_schedules where id=${p.id}`)[0].next_due_at,
    ).toEqual(new Date(next.getTime() + 3 * 86400000));
    expect((await owner`select qty from stk_bins where org_id=${org}`)[0].qty).toBe('10');
  });
});
