import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isRedirect } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { env as publicEnv } from '$env/dynamic/public';
import { emptyDocument, rowResult, type CustomPageDocument } from '$lib/custom-pages/document';
import { CUSTOM_PAGE_CAPTURE_ID } from '$lib/routes/capture-fixtures';
import { runWithRequestCapabilities } from '$server/auth/effective-authority';
import { getDb } from '$server/db/client';
import { getCoreDb } from '$server/db/pg-client';
import { resetAllPgPools } from '$server/db/pg-pool';
import { runWithSqlTrace } from '$server/db/sql-trace';
import { withOrgCore } from '$server/db/with-org-core';
import { resolveFreshCapabilitiesInTransaction } from '$server/services/rbac.service';
import { actions, load as list } from '../../src/routes/(app)/home/pages/+page.server';
import { load as detail } from '../../src/routes/(app)/home/pages/[id]/+page.server';
import { POST } from '../../src/routes/api/custom-pages/[id]/+server';
import {
  CUSTOM_PAGE_CAPTURE_TITLE,
  CUSTOM_PAGES_REVIEW_DDL,
  seedCustomPageCapture,
} from '../../scripts/qa/custom-page-capture';
import { validateMarkedLoopbackPostgres } from '../../scripts/qc/loopback-postgres';

// The hosted QA database seeds the UI-audit organization separately.
const orgA = '5102d593-7108-46af-8659-f938ede967c7';
const orgB = '630b51c6-de5d-49de-a79a-1d174c68d04d';
const writer = 'e90eb802-f212-450a-a994-c594e5541be3';
const scoped = '270a9d24-5219-4dba-96a5-a43ce13f02c2';
const denied = '69937b85-a0fe-448f-9383-0a7b37abb802';
const missing = '0ffe5f55-5f85-41cf-9f30-3a2d03dfb04d';
const orgFixture = {
  id: CUSTOM_PAGE_CAPTURE_ID,
  title: CUSTOM_PAGE_CAPTURE_TITLE,
  revision: 1,
  document: { components: [], actions: [] },
};
const invoke = { kind: 'invoke', revision: 2, actionId: 'refresh' };
const commit = (document: CustomPageDocument, revision = 1) =>
  ({ kind: 'commit', revision, document }) as const;

const contactDocument = (label = 'Contacts'): CustomPageDocument => ({
  components: [
    {
      id: 'records',
      kind: 'table',
      label,
      dataset: 'crm.contacts',
      columns: ['display_name'],
    },
    { id: 'refresh_button', kind: 'button', label: 'Refresh', actionId: 'refresh' },
  ],
  actions: [{ id: 'refresh', kind: 'dataset.read', tableId: 'records' }],
});
const invoiceDocument = (): CustomPageDocument => ({
  ...contactDocument(),
  components: [
    {
      id: 'records',
      kind: 'table',
      label: 'Invoices',
      dataset: 'finance.invoices',
      columns: ['client_name', 'status'],
    },
    { id: 'refresh_button', kind: 'button', label: 'Refresh', actionId: 'refresh' },
  ],
});

let db: ReturnType<typeof postgres>;
let marked = false;
const oldFlag = publicEnv.PUBLIC_CUSTOM_PAGES_ENABLED;

beforeAll(async () => {
  const target = validateMarkedLoopbackPostgres(
    process.env.ITEM96_TEST_DB_URL,
    process.env.REQUIRE_CUSTOM_PAGES_POSTGRES,
    'REQUIRE_CUSTOM_PAGES_POSTGRES',
  );
  db = postgres(target.href, { max: 3, connect_timeout: 3, prepare: false });
  const [identity] = await db<{ marker: string | null; owner: string }[]>`
    select shobj_description(oid, 'pg_database') as marker, current_user as owner
    from pg_database where datname = current_database()`;
  if (identity?.marker !== 'minion-item96-native:v1' || identity.owner !== 'postgres') {
    throw new Error('Use only this suite’s separately marked disposable PostgreSQL database');
  }
  marked = true;
  vi.stubEnv('SUPABASE_DB_URL', target.href);
  vi.stubEnv('TURSO_DB_URL', 'file::memory:');
  vi.stubEnv('HUB_SQL_TRACE', '1');
  vi.stubEnv('SUPABASE_DB_RLS_POOL_SIZE', '2');

  // Reset only this owned disposable relation. Baseline and active migrations
  // are prerequisites, not simulated storage tables or grants.
  await db`drop table if exists public.custom_pages`;
  for (const [id, name] of [
    [orgA, 'Item 96 audit A'],
    [orgB, 'Item 96 audit B'],
  ]) {
    await db`insert into organizations (id,name) values (${id},${name}) on conflict do nothing`;
  }
  for (const [id, role] of [
    [writer, 'owner'],
    [scoped, 'member'],
    [denied, 'member'],
  ]) {
    const email = id + '@item96.test';
    await db`insert into auth.users (id,email) values (${id},${email}) on conflict do nothing`;
    await db`insert into profiles (id,email) values (${id},${email}) on conflict do nothing`;
    for (const org of [orgA, orgB]) {
      await db`insert into organization_members (organization_id,profile_id,role)
        values (${org},${id},${role}) on conflict do nothing`;
    }
  }
  await db`insert into member_roles (org_id,profile_id,role_key) values
    (${orgA},${scoped},'staff'), (${orgA},${denied},'viewer')
    on conflict do nothing`;
  await db`delete from permission_rules where org_id=${orgA} and role_key='staff'
    and module in ('settings','crm','finance')`;
  await db`insert into permission_rules
    (org_id,role_key,module,can_view,can_manage,if_owner,field_level) values
    (${orgA},'staff','settings',false,true,false,0),
    (${orgA},'staff','crm',true,false,true,0),
    (${orgA},'staff','finance',true,false,false,0)`;
  await db`delete from crm_contacts where org_id in (${orgA},${orgB})`;
  await db`insert into crm_contacts (org_id, owner_id, display_name) values
    (${orgA},${scoped},'A owned'), (${orgA},${writer},'A peer'),
    (${orgB},${scoped},'B owned')`;
  await db`delete from fin_invoices where org_id=${orgA} and provider='item96-native'`;
  await db`insert into fin_invoices (org_id,provider,provider_ref,client_name,status,issued_at)
    select ${orgA},'item96-native',i::text,'Fixture invoice ' || i,'issued',
      '2026-01-01'::timestamptz + (i * interval '1 second')
    from generate_series(1,201) as i`;
});

afterAll(async () => {
  publicEnv.PUBLIC_CUSTOM_PAGES_ENABLED = oldFlag;
  if (marked) await resetAllPgPools();
  await db?.end({ timeout: 5 });
  vi.unstubAllEnvs();
});

function localsFor(orgId: string, profileId: string): App.Locals {
  return {
    user: {
      id: profileId,
      supabaseId: profileId,
      role: 'user',
      email: 'item96@test',
      displayName: null,
    },
    tenantCtx: { db: getDb(), tenantId: orgId },
  };
}

/** Seeded request identity only. Compose fresh authority from PostgreSQL, then
 * exercise the same request-scoped capability path used by Hub handlers. */
async function actor(org: string, profile: string) {
  const { capabilities } = await getCoreDb().transaction((tx) =>
    resolveFreshCapabilitiesInTransaction(tx, org, profile),
  );
  const locals = localsFor(org, profile);
  return {
    locals,
    run: <T>(fn: () => T) =>
      runWithRequestCapabilities({ orgId: org, profileId: profile, capabilities }, fn),
  };
}
type Actor = Awaited<ReturnType<typeof actor>>;

async function post(as: Actor, id: string, body: unknown, signal?: AbortSignal) {
  return as.run(() =>
    POST({
      locals: as.locals,
      params: { id },
      request: new Request('http://127.0.0.1/api/custom-pages/' + id, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      }),
    } as Parameters<typeof POST>[0]),
  );
}

function open(as: Actor, id: string) {
  return as.run(() =>
    detail({
      locals: as.locals,
      params: { id },
      setHeaders: vi.fn(),
    } as unknown as Parameters<typeof detail>[0]),
  );
}

function collection(as: Actor, query = '') {
  return as.run(() =>
    list({
      locals: as.locals,
      url: new URL('http://127.0.0.1/home/pages' + query),
      setHeaders: vi.fn(),
    } as unknown as Parameters<typeof list>[0]),
  );
}

async function create(as: Actor, title: string, query = '') {
  const body = new FormData();
  body.set('title', title);
  try {
    await as.run(() =>
      actions.default({
        locals: as.locals,
        request: new Request('http://127.0.0.1/home/pages' + query, { method: 'POST', body }),
      } as Parameters<typeof actions.default>[0]),
    );
  } catch (cause) {
    if (isRedirect(cause) && cause.status === 303) {
      const id = cause.location.split('/').at(-1);
      if (id) return id;
    }
    throw cause;
  }
  throw new Error('Create did not redirect to a durable page');
}

async function traces<T>(fn: () => Promise<T>, transactions: number): Promise<T> {
  const log = vi.spyOn(console, 'log');
  try {
    const result = await runWithSqlTrace('item96-native', fn);
    expect(log.mock.calls.map(([line]) => line)).toContainEqual(
      expect.stringMatching(new RegExp(`item96-native · .* · ${transactions} transactions ·`)),
    );
    return result;
  } finally {
    log.mockRestore();
  }
}

it('defaults off before storage and reports missing enabled storage without provider access', async () => {
  const as = await actor(orgA, writer);
  publicEnv.PUBLIC_CUSTOM_PAGES_ENABLED = '';
  await traces(async () => {
    await expect(collection(as)).rejects.toMatchObject({ status: 404 });
    await expect(collection(as, '?conversion=preview')).rejects.toMatchObject({ status: 404 });
    await expect(open(as, missing)).rejects.toMatchObject({ status: 404 });
    await expect(create(as, 'Disabled page')).rejects.toMatchObject({ status: 404 });
    await expect(post(as, missing, invoke)).rejects.toMatchObject({ status: 404 });
  }, 0);
  publicEnv.PUBLIC_CUSTOM_PAGES_ENABLED = 'true';
  await expect(collection(as)).rejects.toMatchObject({ status: 503 });
  await expect(open(as, missing)).rejects.toMatchObject({ status: 503 });
  await expect(create(as, 'No backing table')).rejects.toMatchObject({ status: 503 });
  await traces(() => expect(post(as, missing, invoke)).rejects.toMatchObject({ status: 503 }), 1);
});

describe('review DDL under the actual application role', () => {
  beforeAll(async () => {
    await db.unsafe(await readFile(CUSTOM_PAGES_REVIEW_DDL, 'utf8'));
    for (let n = 0; n < 2; n += 1) {
      await db.begin((tx) => seedCustomPageCapture(tx, orgA, writer));
    }
    publicEnv.PUBLIC_CUSTOM_PAGES_ENABLED = 'true';
  });

  it('compares one typed Sandbox page within the organization without writing either page', async () => {
    const filter = {
      v: 1,
      type: 'filter',
      var: 'category',
      control: 'select',
      options: { dataset: 'finance.products', col: 'category' },
      default: { kind: 'select', value: 'Supplies' },
    };
    const table = {
      v: 1,
      type: 'table',
      source: { dataset: 'finance.products', select: ['name', 'category'], limit: 10 },
      listens: [{ var: 'category', col: 'category' }],
    };
    await db`insert into sandbox_elements (org_id, page, title, position, spec) values
      (${orgA}, 'default', 'Category', 0, ${db.json(filter)}),
      (${orgA}, 'default', 'Products', 1, ${db.json(table)})`;
    await db`insert into fin_product_categories (org_id, name, color) values
      (${orgA}, 'Equipment', '#3b82f6'),
      (${orgA}, 'Supplies', '#3b82f6'),
      (${orgB}, 'Supplies', '#3b82f6')`;
    await db`insert into fin_products (org_id, code, name, category, unit_price) values
      (${orgA}, 'cp-one', 'Desk lamp', 'Equipment', 0),
      (${orgA}, 'cp-two', 'Pencils', 'Supplies', 0),
      (${orgA}, 'cp-three', 'Sketch pad', 'Supplies', 0),
      (${orgB}, 'cp-other', 'Other organization row', 'Supplies', 0)`;
    const a = await actor(orgA, writer);
    const preview = '?conversion=preview';
    const stored = async () => ({
      legacy: await db`select * from sandbox_elements where org_id=${orgA} order by position`,
      pages: await db`select * from custom_pages where org_id=${orgA} order by id`,
    });
    const before = await stored();
    const first = await collection(a, preview);
    expect(first).toMatchObject({
      conversion: {
        kind: 'ready',
        source: {
          rows: {
            rows: [
              { name: 'Pencils', category: 'Supplies' },
              { name: 'Sketch pad', category: 'Supplies' },
            ],
          },
        },
        snapshot: {
          rows: {
            rows: [
              { name: 'Desk lamp', category: 'Equipment' },
              { name: 'Pencils', category: 'Supplies' },
              { name: 'Sketch pad', category: 'Supplies' },
            ],
          },
        },
      },
    });
    expect(await collection(a, preview)).toEqual(first);
    expect(await collection(await actor(orgB, writer), preview)).toMatchObject({
      conversion: { kind: 'empty' },
    });
    await expect(collection(await actor(orgA, denied), preview)).rejects.toMatchObject({
      status: 403,
    });
    await expect(create(a, 'Preview must not save', preview)).rejects.toMatchObject({
      status: 405,
    });
    expect(await stored()).toEqual(before);

    await db`update permission_rules set can_view=false
      where org_id=${orgA} and role_key='staff' and module='finance'`;
    try {
      const restricted = await actor(orgA, scoped);
      await traces(async () => {
        expect(await collection(restricted, preview)).toMatchObject({
          conversion: { kind: 'unavailable' },
        });
      }, 1);
    } finally {
      await db`update permission_rules set can_view=true
        where org_id=${orgA} and role_key='staff' and module='finance'`;
    }

    await db`update sandbox_elements set js='throw new Error("raw widget ran")'
      where org_id=${orgA} and title='Products'`;
    try {
      // Refusal reads the element list only. No provider or renderer runs.
      await traces(async () => {
        const refused = await collection(a, preview);
        expect(refused).toMatchObject({ conversion: { kind: 'manual' } });
        expect(JSON.stringify(refused)).not.toContain('raw widget ran');
      }, 1);
    } finally {
      await db`update sandbox_elements set js='' where org_id=${orgA} and title='Products'`;
    }
  });

  it('creates and reopens a blank page, with matching audit seed and org-local collection', async () => {
    const a = await actor(orgA, scoped); // manage grant does not entail settings:view
    const b = await actor(orgB, writer);
    expect(await open(a, CUSTOM_PAGE_CAPTURE_ID)).toMatchObject({ page: orgFixture });
    const aid = await create(a, '  Blank A  ');
    const bid = await create(b, 'Blank B');
    expect(await open(a, aid)).toMatchObject({
      page: { id: aid, revision: 1, title: 'Blank A', document: { components: [], actions: [] } },
    });
    expect(await collection(a)).toMatchObject({
      pages: expect.arrayContaining([expect.objectContaining({ id: aid })]),
    });
    expect(await collection(b)).toEqual({ pages: [{ id: bid, title: 'Blank B', revision: 1 }] });
    await expect(open(b, aid)).rejects.toMatchObject({ status: 404 });
    await expect(open(b, missing)).rejects.toMatchObject({ status: 404 });
    await traces(async () => {
      const deniedForeign = await post(b, aid, commit(contactDocument()));
      const deniedMissing = await post(b, missing, commit(contactDocument()));
      expect([deniedForeign.status, await deniedForeign.json()]).toEqual([
        deniedMissing.status,
        await deniedMissing.json(),
      ]);
      expect(deniedForeign.status).toBe(404);
    }, 2);
    expect(await open(b, bid)).toMatchObject({ page: { revision: 1, document: emptyDocument } });
  });

  it('enforces scoped role, exact grants, forced RLS and globally unambiguous URLs in PostgreSQL', async () => {
    const a = { db: getCoreDb(), tenantId: orgA, profileId: writer };
    const b = { ...a, tenantId: orgB };
    const [policy] = await db`select relrowsecurity,relforcerowsecurity from pg_class
      where oid = 'public.custom_pages'::regclass`;
    expect(policy).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const [grant] = await db`select has_table_privilege(${role}, 'public.custom_pages',
        'select,insert,update,delete') as allowed`;
      expect(grant.allowed).toBe(false);
    }
    const [identity] = await withOrgCore(a, (tx) =>
      tx.execute(sql`select
      current_user::text as role, current_setting('app.current_org_id') as org,
      current_setting('app.current_profile_id') as profile`),
    );
    expect(identity).toEqual({ role: 'app_ledger', org: orgA, profile: writer });
    expect(
      await withOrgCore(b, (tx) =>
        tx.execute(sql`select id from public.custom_pages
      where id = ${CUSTOM_PAGE_CAPTURE_ID}::uuid`),
      ),
    ).toEqual([]);
    await expect(
      withOrgCore(b, (tx) =>
        tx.execute(sql`insert into public.custom_pages (org_id,title,document)
      values (${orgA},'Wrong org','{}')`),
      ),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(
      withOrgCore(a, (tx) => tx.execute(sql`delete from public.custom_pages`)),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(
      withOrgCore(a, (tx) => tx.execute(sql`update public.custom_pages set title='wrong'`)),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(
      withOrgCore(b, (tx) =>
        tx.execute(sql`insert into public.custom_pages (id,org_id,title,document)
      values (${CUSTOM_PAGE_CAPTURE_ID}::uuid,${orgB},'Duplicate URL','{}')`),
      ),
    ).rejects.toMatchObject({ cause: { code: '23505' } });
  });

  it('blocks an unprivileged author/viewer before page storage and rechecks a revoked grant', async () => {
    const a = await actor(orgA, writer);
    const id = await create(a, 'Authority changes');
    const noManage = await actor(orgA, denied);
    await traces(async () => {
      await expect(collection(noManage)).rejects.toMatchObject({ status: 403 });
      await expect(open(noManage, id)).rejects.toMatchObject({ status: 403 });
      await expect(create(noManage, 'Denied')).rejects.toMatchObject({ status: 403 });
      await expect(post(noManage, id, commit(contactDocument()))).rejects.toMatchObject({
        status: 403,
      });
      await expect(post(noManage, id, invoke)).rejects.toMatchObject({ status: 403 });
    }, 0);
    const manager = await actor(orgA, scoped);
    expect(
      (await post(manager, id, { kind: 'validate', revision: 1, document: contactDocument() }))
        .status,
    ).toBe(200);
    await db`update permission_rules set can_manage=false
      where org_id=${orgA} and role_key='staff' and module='settings'`;
    try {
      const revoked = await actor(orgA, scoped);
      await traces(
        () =>
          expect(post(revoked, id, commit(contactDocument()))).rejects.toMatchObject({
            status: 403,
          }),
        0,
      );
      expect(await open(a, id)).toMatchObject({ page: { revision: 1, document: emptyDocument } });
    } finally {
      await db`update permission_rules set can_manage=true
        where org_id=${orgA} and role_key='staff' and module='settings'`;
    }
  });

  it('forces two concurrent writers past validation and accepts exactly one CAS', async () => {
    const as = await actor(orgA, writer);
    const id = await create(as, 'Contended');
    const left = contactDocument('Left wins');
    const right = contactDocument('Right wins');
    let contenders: readonly Promise<Response>[] = [];
    try {
      await db.begin(async (lock) => {
        await lock`select id from custom_pages where id=${id} for update`;
        contenders = [post(as, id, commit(left)), post(as, id, commit(right))];
        for (const pending of contenders) void pending.catch(() => {});
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const [waiters] = await db<
            { count: number }[]
          >`select count(*)::int as count from pg_stat_activity
            where wait_event_type = 'Lock' and query like '%update public.custom_pages%'`;
          if (waiters.count === 2) return;
          await delay(25);
        }
        throw new Error('Both real UPDATEs must be queued before releasing the row lock');
      });
    } finally {
      await Promise.allSettled(contenders);
    }
    const receipts = await Promise.all(contenders);
    expect(receipts.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = receipts[0].ok ? left : right;
    expect(await receipts[receipts[0].ok ? 0 : 1].json()).toMatchObject({
      kind: 'committed',
      page: { id, revision: 2, document: winner },
    });
    expect(await open(as, id)).toMatchObject({ page: { revision: 2, document: winner } });
    const invalid = contactDocument();
    invalid.components[0].id = 'another_id';
    invalid.actions[0].tableId = 'another_id';
    expect((await post(as, id, commit(invalid, 2))).status).toBe(400);
    expect((await post(as, id, commit(contactDocument('Stale')))).status).toBe(409);
    expect(await open(as, id)).toMatchObject({ page: { revision: 2, document: winner } });
  });

  it('runs only the current viewer’s bounded read with owner scope, masking and no stale provider access', async () => {
    const owner = await actor(orgA, writer);
    const viewer = await actor(orgA, scoped);
    const contacts = await create(owner, 'CRM read');
    const invoices = await create(owner, 'Finance read');
    expect((await post(owner, contacts, commit(contactDocument()))).status).toBe(200);
    expect((await post(owner, invoices, commit(invoiceDocument()))).status).toBe(200);
    await traces(async () => {
      const response = await post(viewer, contacts, invoke);
      expect(await response.json()).toMatchObject({
        kind: 'rows',
        componentId: 'records',
        value: { rows: [{ display_name: 'A owned' }] },
      });
    }, 2);
    const result = await post(viewer, invoices, invoke);
    const checked = rowResult.parse((await result.json()).value);
    expect(checked.rows).toHaveLength(200);
    expect(checked.limited).toBe(true);
    expect(checked.rows).toEqual(
      Array.from({ length: 200 }, () => ({
        client_name: '***',
        status: 'issued',
      })),
    );
    const unmasked = rowResult.parse((await (await post(owner, invoices, invoke)).json()).value);
    expect(unmasked.rows[0]).toEqual({ client_name: 'Fixture invoice 201', status: 'issued' });

    await traces(async () => {
      expect(
        (await post(viewer, contacts, { ...invoke, dataset: 'finance.invoices' })).status,
      ).toBe(400);
      expect((await post(viewer, contacts, invoke, AbortSignal.abort())).status).toBe(499);
    }, 0);
    await traces(async () => {
      expect((await post(viewer, contacts, { ...invoke, revision: 1 })).status).toBe(409);
      expect((await post(viewer, invoices, { ...invoke, actionId: 'other_action' })).status).toBe(
        404,
      );
    }, 2);
    await db`update permission_rules set can_view=false where org_id=${orgA} and role_key='staff' and module='crm'`;
    try {
      const revoked = await actor(orgA, scoped);
      await traces(async () => {
        const response = await post(revoked, contacts, invoke);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'dataset_forbidden' });
      }, 1); // page lookup only, no provider SQL
    } finally {
      await db`update permission_rules set can_view=true where org_id=${orgA} and role_key='staff' and module='crm'`;
    }
    expect(await open(owner, contacts)).toMatchObject({
      page: { revision: 2, document: contactDocument() },
    });
    expect(await open(owner, invoices)).toMatchObject({
      page: { revision: 2, document: invoiceDocument() },
    });
  });
});
