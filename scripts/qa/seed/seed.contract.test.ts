/**
 * Contract test for the QA seed matrix (spec §7 S3 DoD). Skips entirely when
 * `HUB_TEST_DB_URL` is unset — same convention as every other
 * `*.sql.integration.test.ts` in this repo (`src/server/test-utils/test-db-url.ts`).
 *
 * Flow: run the real seed once (idempotent — safe against an already-seeded
 * DB), assert every matrix id resolved to a real row, run a handful of extra
 * state assertions the generic {table,where} check can't express, then prove
 * idempotency by running the seed again and diffing the total row count.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { createClient as createLibsqlClient, type Client as LibsqlClient } from '@libsql/client';
import { testDatabaseUrl } from '../../../src/server/test-utils/test-db-url';
import { runSeed } from './index';
import { countAllSeededRows, type RowRef } from './db';
import { MATRIX, matrixById } from './matrix';
import { resolveBranding } from '../../../src/lib/branding';
import { matrixUuid } from './ids';
import { MODULES } from '../../../src/server/services/rbac.service';
import { templateCaps } from '../../../src/server/services/role-templates';
import { GRANT_HALF_USED, GRANT_EXHAUSTED } from './pos';
import { CHAIN_INVOICE_ID } from './stock';
import {
  ORG_BUSINESS,
  ORG_PERSONAL,
  ORG_ROLE_TEMPLATES,
  SIMULATION_OWNER_TWO_ORGS,
  userId,
} from './tenancy';

const dbUrl = testDatabaseUrl();
const MATRIX_BY_ID = matrixById();

describe.skipIf(!dbUrl)('QA seed matrix contract', () => {
  let sql: ReturnType<typeof postgres>;
  let libsql: LibsqlClient;
  let registered: ReadonlyMap<string, RowRef>;

  it('seeds two full pages of On conversations and an interleaved WhatsApp population', async () => {
    const org = matrixUuid('tenancy.org.business.plugins-off');
    const ledger = await sql<{ channel: string; count: number }[]>`
      select channel, count(distinct chat_id)::int as count from messages
      where org_id = ${org} and client_id like 'qa-plugin-off-%'
      group by channel order by channel`;
    const threads = await sql<{ channel: string; count: number }[]>`
      select channel, count(*)::int as count from crm_chat_threads
      where org_id = ${org} group by channel order by channel`;
    expect(ledger, 'W0 requires two full 25-row pages even after WhatsApp is excluded').toEqual([
      { channel: 'telegram', count: 51 },
      { channel: 'whatsapp', count: 51 },
    ]);
    expect(threads).toEqual(ledger);
  });

  it('pins plugin proof orgs, module flags, role grants and distinct fixture accounts', async () => {
    const orgB = matrixUuid('tenancy.org.business.plugins-off');
    const orgs = [ORG_BUSINESS, orgB];
    const modules = await sql`
      select org_id, module_id, enabled from app_modules
      where org_id = any(${orgs}::text[]) and module_id in ('crm', 'scheduling', 'flows')`;
    expect(modules).toHaveLength(6);
    expect(modules.every((row) => row.enabled === true)).toBe(true);
    const plans = await sql`
      select org_id, plan_key from org_plans where org_id = any(${orgs}::uuid[])`;
    expect(plans).toHaveLength(2);
    expect(plans.every((row) => row.plan_key === 'premium')).toBe(true);

    const grants = await sql`
      select role_key, module, can_view, can_manage from permission_rules
      where org_id = ${orgB} and ((role_key = 'staff' and module = 'crm')
        or (role_key = 'admin' and module in ('settings', 'users'))
        or (role_key = 'manager' and module = 'crm'))`;
    expect(grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role_key: 'staff', module: 'crm', can_view: false }),
        expect.objectContaining({ role_key: 'manager', module: 'crm', can_view: true }),
        expect.objectContaining({ role_key: 'admin', module: 'settings', can_manage: true }),
        expect.objectContaining({ role_key: 'admin', module: 'users', can_manage: true }),
      ]),
    );
    const accounts = await sql<{ org_id: string; account_id: string }[]>`
      select distinct org_id, account_id from messages where org_id = any(${orgs}::text[])
        and client_id like 'qa-plugin-off-%' and channel = 'whatsapp'`;
    expect(accounts).toHaveLength(2);
    expect(new Set(accounts.map((row) => row.account_id)).size).toBe(2);
  });

  it('stock recovery seed is terminal and agrees with the released reservation', async () => {
    const rows = await sql`select i.state,j.status,a.status as accrual_status
      from stock_work_intents i join bg_jobs j on j.id=i.job_id
      join stk_accruals a on a.org_id=i.org_id and a.source=i.source and a.source_id::text=i.source_id
      where i.org_id=${ORG_BUSINESS} and i.source='booking' and i.source_id=${matrixUuid('sched.booking.cancelled')}`;
    expect(rows).toEqual([{ state: 'settled', status: 'done', accrual_status: 'released' }]);
  });

  it('branding fixtures preserve null automatic modes, explicit defaults and independent authorized actors', async () => {
    for (const [key, expected, source, hubName] of [
      ['short', 'Faces', 'organization', null],
      ['long', 'MINION', 'default', null],
      ['custom', 'Clínica Faces', 'custom', 'Clínica Faces'],
      ['minion', 'MINION', 'custom', 'MINION'],
      ['maximum', 'WWWWWWWWWWWWWWW', 'custom', 'WWWWWWWWWWWWWWW'],
    ] as const) {
      const id = matrixUuid(`tenancy.branding.${key}`);
      const [row] = await sql<
        { id: string; name: string; hub_name: string | null }[]
      >`select id,name,hub_name from organizations where id=${id}::uuid`;
      expect(row.hub_name).toBe(hubName);
      expect(resolveBranding(row)).toMatchObject({ name: expected, source });
      expect(
        await sql`select role from organization_members where organization_id=${id}::uuid and profile_id=${registered.get('tenancy.user.branding-owner')!.where.id}::uuid`,
      ).toEqual([{ role: 'owner' }]);
      expect(
        await sql`select role from organization_members where organization_id=${id}::uuid and profile_id=${registered.get('tenancy.user.branding-staff')!.where.id}::uuid`,
      ).toEqual([{ role: 'member' }]);
    }
  });

  it('new role model seeds exactly one local Administrator and never falls back for missing assignments', async () => {
    expect(
      await sql`select role_model,default_role_key from organizations where id=${ORG_ROLE_TEMPLATES}::uuid`,
    ).toMatchObject([{ role_model: 'organization', default_role_key: 'custom-administrator' }]);
    expect(await sql`select key from org_roles where org_id=${ORG_ROLE_TEMPLATES}`).toEqual([
      { key: 'custom-administrator' },
    ]);
    const assignments =
      await sql`select role_key from member_roles where org_id=${ORG_ROLE_TEMPLATES}::uuid`;
    expect(assignments).toHaveLength(2);
    expect(assignments.every((r) => r.role_key === 'custom-administrator')).toBe(true);
    const rules =
      await sql`select module,can_view,can_create,can_edit,can_delete,can_export,can_manage,if_owner,field_level
      from permission_rules where org_id=${ORG_ROLE_TEMPLATES}::uuid and role_key='custom-administrator'`;
    expect(rules.map((r) => r.module).sort()).toEqual([...MODULES].sort());
    for (const module of MODULES) {
      const caps = templateCaps('admin', module);
      expect(rules.find((r) => r.module === module)).toEqual({
        module,
        can_view: caps.view,
        can_create: caps.create,
        can_edit: caps.edit,
        can_delete: caps.delete,
        can_export: caps.export,
        can_manage: caps.manage,
        if_owner: false,
        field_level: ['crm', 'finance', 'scheduling'].includes(module) ? 1 : 0,
      });
    }
    expect(
      await sql`select role_key from member_roles where org_id=${ORG_ROLE_TEMPLATES}::uuid and profile_id=${userId('tenancy.user.organization-missing-role')}::uuid`,
    ).toHaveLength(0);
    expect(
      await sql`select role_model from organizations where id in (${ORG_BUSINESS}::uuid,${ORG_PERSONAL}::uuid)`,
    ).toMatchObject([{ role_model: 'legacy' }, { role_model: 'legacy' }]);
  });

  it('role-simulation fixtures keep access management separate from settings and preserve CRM limits', async () => {
    const rows = await sql<
      { module: string; can_manage: boolean; if_owner: boolean; field_level: number }[]
    >`
      select module,can_manage,if_owner,field_level from permission_rules where org_id=${ORG_BUSINESS}::uuid and role_key='custom-qa-access'`;
    expect(rows.find((r) => r.module === 'users')?.can_manage).toBe(true);
    expect(rows.find((r) => r.module === 'settings')).toBeUndefined();
    expect(rows.find((r) => r.module === 'crm')).toMatchObject({ if_owner: true, field_level: 0 });
    const foreign =
      await sql`select key from org_roles where org_id<>${ORG_BUSINESS} and key in ('custom-qa-access','custom-qa-empty')`;
    expect(foreign).toHaveLength(0);
  });

  beforeAll(async () => {
    process.env.SUPABASE_DB_URL ??= dbUrl;
    process.env.PUBLIC_SUPABASE_URL ??= 'http://127.0.0.1:54421';
    // TODO(handoff): SUPABASE_SERVICE_ROLE_KEY is generated by `supabase start`
    // (S1/S2's bootstrap, owned by a concurrent agent in this worktree) and
    // isn't something this test can fabricate — export it before running
    // `bun run qa:seed:verify`, or this suite fails fast with a clear message
    // instead of a confusing GoTrue 401.
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('SUPABASE_SERVICE_ROLE_KEY is required to run the QA seed contract test.');
    }
    const result = await runSeed();
    registered = result.registered;
    expect(
      result.missing,
      `matrix ids never registered by a seed module: ${result.missing.join(', ')}`,
    ).toEqual([]);
    sql = postgres(dbUrl!, { prepare: false, max: 3 });
    libsql = createLibsqlClient({
      url: process.env.TURSO_DB_URL ?? 'file:./data/qa/minion_hub.db',
      authToken: process.env.TURSO_DB_AUTH_TOKEN,
    });
  }, 120_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    libsql?.close();
  });

  function ident(name: string): string {
    if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`unsafe identifier: ${name}`);
    return `"${name}"`;
  }

  /** `gateway.*` ids live in libsql, not Postgres — Postgres even has an
   *  UNRELATED table also named `sessions` (@minion-stack/db/pg/schema),
   *  so routing on the matrix entry's domain (not the table name) is the
   *  only way to avoid silently querying the wrong database. */
  async function rowExists(matrixId: string, ref: RowRef): Promise<boolean> {
    const keys = Object.keys(ref.where);
    const isGateway = MATRIX_BY_ID.get(matrixId)?.domain === 'gateway';
    if (isGateway) {
      const conditions = keys.map((k) => `${ident(k)} = ?`).join(' and ');
      const values = keys.map((k) => ref.where[k]);
      const result = await libsql.execute({
        sql: `select 1 as x from ${ident(ref.table)} where ${conditions} limit 1`,
        args: values as (string | number | boolean | null)[],
      });
      return result.rows.length > 0;
    }
    const conditions = keys.map((k, i) => `${ident(k)} = $${i + 1}`).join(' and ');
    const values = keys.map((k) => ref.where[k]);
    const rows = await sql.unsafe<{ x: number }[]>(
      `select 1 as x from ${ident(ref.table)} where ${conditions} limit 1`,
      values,
    );
    return rows.length > 0;
  }

  it.each(MATRIX.map((entry) => [entry.id, entry.why] as const))('%s — %s', async (matrixId) => {
    const ref = registered.get(matrixId);
    expect(ref, `${matrixId} was never registered by a seed module`).toBeDefined();
    const exists = await rowExists(matrixId, ref!);
    if (ref!.expect === 'absent') {
      expect(
        exists,
        `${matrixId}: expected NO row matching ${ref!.table} ${JSON.stringify(ref!.where)}, but one exists`,
      ).toBe(false);
    } else {
      expect(
        exists,
        `${matrixId}: no row matches ${ref!.table} ${JSON.stringify(ref!.where)}`,
      ).toBe(true);
    }
  });

  it('pos.grant.half-used has exactly 4 live redemptions of 6 (incl. sched.booking.fully-linked)', async () => {
    const [row] = await sql<{ live: number; total: number }[]>`
      select
        (select count(*)::int from pos_package_redemptions where grant_id = ${GRANT_HALF_USED} and reversed_at is null) as live,
        (select sessions_total from pos_package_grants where id = ${GRANT_HALF_USED}) as total
    `;
    expect(row.live).toBe(4);
    expect(row.total).toBe(6);
  });

  it('pos.grant.exhausted has live redemptions equal to sessions_total', async () => {
    const [row] = await sql<{ live: number; total: number }[]>`
      select
        (select count(*)::int from pos_package_redemptions where grant_id = ${GRANT_EXHAUSTED} and reversed_at is null) as live,
        (select sessions_total from pos_package_grants where id = ${GRANT_EXHAUSTED}) as total
    `;
    expect(row.live).toBe(row.total);
  });

  it('simulation org-switch owner is a separate ordinary profile with owner membership in both orgs', async () => {
    const profileId = userId(SIMULATION_OWNER_TWO_ORGS);
    expect(profileId).not.toBe(userId('tenancy.user.owner'));
    expect(await sql`select role from profiles where id=${profileId}::uuid`).toEqual([
      { role: 'user' },
    ]);
    const memberships = await sql<{ org_id: string; role: string; role_key: string }[]>`
      select m.organization_id::text as org_id,m.role,r.role_key from organization_members m
      join member_roles r on r.org_id=m.organization_id and r.profile_id=m.profile_id
      where m.profile_id=${profileId}::uuid order by m.organization_id`;
    expect(memberships).toEqual(
      [ORG_BUSINESS, ORG_PERSONAL]
        .sort()
        .map((org_id) => ({ org_id, role: 'owner', role_key: 'owner' })),
    );
    expect(
      await sql`select organization_id from organization_members where profile_id=${userId('tenancy.user.owner')}::uuid`,
    ).toEqual([{ organization_id: ORG_BUSINESS }]);
  });

  it('tenancy.user.legacy-member has organization_members but no member_roles row', async () => {
    const legacyMemberId = userId('tenancy.user.legacy-member');
    const [membership] = await sql<{ n: number }[]>`
      select count(*)::int as n from organization_members where organization_id = ${ORG_BUSINESS} and profile_id = ${legacyMemberId}
    `;
    const [roles] = await sql<{ n: number }[]>`
      select count(*)::int as n from member_roles where org_id = ${ORG_BUSINESS} and profile_id = ${legacyMemberId}
    `;
    expect(membership.n).toBe(1);
    expect(roles.n).toBe(0);
  });

  it('every ordinary QA-login persona has an active personal agent and pointer', async () => {
    const ordinaryEmails = [
      'tenancy.user.owner@qa.minion.test',
      'tenancy.user.admin@qa.minion.test',
      'tenancy.user.manager@qa.minion.test',
      'tenancy.user.staff@qa.minion.test',
      'tenancy.user.viewer@qa.minion.test',
      'tenancy.user.custom-role@qa.minion.test',
      'tenancy.user.legacy-member@qa.minion.test',
      'tenancy.user.platform-admin@qa.minion.test',
      'tenancy.user.service-account@qa.minion.test',
      'tenancy.user.two-orgs@qa.minion.test',
      'tenancy.user.simulation-owner-two-orgs@qa.minion.test',
      'formula.persona.finance-masked@qa.minion.test',
      'presentation.persona.finance-masked-manager@qa.minion.test',
      'ui-audit-owner@minion.test',
      'ui-audit-manager@minion.test',
      'ui-audit-member@minion.test',
      'ui-audit-restricted@minion.test',
    ];
    const missing = await sql<{ email: string }[]>`
      select p.email
      from profiles p
      left join personal_agents pa on pa.profile_id = p.id
      where lower(btrim(p.email)) = any(${ordinaryEmails})
      and (
        pa.profile_id is null
        or nullif(btrim(pa.agent_id), '') is null
        or nullif(btrim(pa.display_name), '') is null
        or pa.provisioning_status <> 'active'
        or p.personal_agent_id is distinct from pa.agent_id
      )
      order by p.email
    `;
    expect(missing.map((row) => row.email)).toEqual([]);
    const [covered] = await sql<{ count: number }[]>`
      select count(*)::int as count from profiles
      where lower(btrim(email)) = any(${ordinaryEmails})
    `;
    expect(covered?.count).toBe(ordinaryEmails.length);
  });

  it('preserves the intentional pending-agent and no-org onboarding fixtures', async () => {
    const [pending] = await sql<{ status: string }[]>`
      select pa.provisioning_status as status
      from profiles p
      join personal_agents pa on pa.profile_id = p.id
      where p.email = 'tenancy.user.pending-agent@qa.minion.test'
    `;
    const [noOrg] = await sql<{ count: number }[]>`
      select count(pa.profile_id)::int as count
      from profiles p
      left join personal_agents pa on pa.profile_id = p.id
      where p.email = 'tenancy.user.no-org@qa.minion.test'
    `;
    expect(pending?.status).toBe('pending');
    expect(noOrg?.count).toBe(0);
  });

  it('tenancy.sandbox.hello is a renderable element on the business org default page', async () => {
    const [element] = await sql<
      { org_id: string; page: string; html: string; w: number; created_by: string | null }[]
    >`
      select org_id, page, html, w, created_by::text from sandbox_elements
      where id = ${matrixUuid('tenancy.sandbox.hello')}
    `;
    expect(element.org_id).toBe(ORG_BUSINESS);
    expect(element.page).toBe('default');
    expect(element.html.length).toBeGreaterThan(0);
    expect(element.w).toBeGreaterThanOrEqual(1);
    expect(element.created_by).toBe(userId('tenancy.user.owner'));
  });

  it('tenancy.sandbox.kpi is a kpi block with an empty custom body on the same page', async () => {
    const [block] = await sql<
      { org_id: string; page: string; html: string; type: string | null; dataset: string | null }[]
    >`
      select org_id, page, html, spec->>'type' as type, spec->'source'->>'dataset' as dataset
      from sandbox_elements where id = ${matrixUuid('tenancy.sandbox.kpi')}
    `;
    expect(block.org_id).toBe(ORG_BUSINESS);
    expect(block.page).toBe('default');
    expect(block.html).toBe('');
    expect(block.type).toBe('kpi');
    expect(block.dataset).toBe('pos.tickets');
  });

  it('tenancy.nav.staff-section holds a Sell link and the moved Appointments main', async () => {
    const [row] = await sql<
      {
        value: {
          sections: { slug: string; pages: { id: string; kind: string; target: string }[] }[];
        };
      }[]
    >`
      select value from app_nav_config where org_id = ${ORG_BUSINESS}
    `;
    const [staff] = row.value.sections;
    expect(staff.slug).toBe('staff');
    expect(staff.pages.map((p) => p.id)).toEqual(['k3x9q2', 'a1b2c3']);
    expect(staff.pages.map((p) => p.kind)).toEqual(['link', 'main']);
    expect(staff.pages.map((p) => p.target)).toEqual(['/pos/sell', '/pos/appointments']);
  });

  it('tenancy.nav.staff-sell-viewer-rule denies view', async () => {
    const [row] = await sql<{ can_view: boolean }[]>`
      select can_view from permission_rules
      where org_id = ${ORG_BUSINESS} and role_key = 'viewer' and module = 'page:k3x9q2'
    `;
    expect(row.can_view).toBe(false);
  });

  it('att.file.near-quota sits within 1% under orgQuotaBytes', async () => {
    const quota = Number(process.env.ATTACHMENT_ORG_QUOTA_BYTES) || 2 * 1024 * 1024 * 1024;
    const ref = registered.get('att.file.near-quota')!;
    // postgres.js returns bigint columns as strings to avoid precision loss.
    const [row] = await sql<
      { size_bytes: string }[]
    >`select size_bytes from files where id = ${ref.where.id as string}`;
    const sizeBytes = Number(row.size_bytes);
    expect(sizeBytes).toBeLessThan(quota);
    expect(sizeBytes).toBeGreaterThan(quota * 0.99);
  });

  it('stock.entry.issue-duplicate-invoice-id: a case/space variant of the same invoiceId is rejected', async () => {
    const duplicateEntryId = '00000000-0000-4000-8000-0000000000fe';
    const attempt = sql`
      insert into stk_entries (id, org_id, human_id, type, status, metadata)
      values (${duplicateEntryId}, ${ORG_BUSINESS}, 'STE-QA-DUP', 'issue', 'draft', ${sql.json({
        invoiceId: `  ${CHAIN_INVOICE_ID.toLowerCase()}  `,
      })})
    `;
    await expect(attempt).rejects.toMatchObject({ code: '23505' });
  });

  it('activity.*: 90 days of business activity inside the window and working hours', async () => {
    const [b] = await sql<{ n: number; off: number; recent: number }[]>`
      select
        count(*)::int as n,
        count(*) filter (
          where extract(dow from start_time at time zone 'America/Lima') = 0
             or extract(hour from start_time at time zone 'America/Lima') not between 9 and 19
             or start_time < now() - interval '91 days' or start_time > now()
        )::int as off,
        count(*) filter (where start_time > now() - interval '30 days')::int as recent
      from sched_bookings where org_id = ${ORG_BUSINESS} and uid like 'ACT-BK-%'
    `;
    expect(b.n).toBeGreaterThanOrEqual(150);
    expect(b.n).toBeLessThanOrEqual(250);
    expect(b.off).toBe(0);
    expect(b.recent).toBeGreaterThan(30);
    const [t] = await sql<{ n: number; orphan: number }[]>`
      select count(*)::int as n,
        count(*) filter (where not exists (select 1 from pos_payments p where p.ticket_id = pos_tickets.id))::int as orphan
      from pos_tickets where org_id = ${ORG_BUSINESS} and human_id like 'ACT-TKT-%'
    `;
    expect(t.n).toBeGreaterThanOrEqual(80);
    expect(t.orphan).toBe(0);
    const [i] = await sql<{ n: number; clients: number }[]>`
      select count(*)::int as n, count(distinct client_id)::int as clients
      from fin_invoices where org_id = ${ORG_BUSINESS} and provider_ref like 'ACT-INV-%'
    `;
    expect(i.n).toBeGreaterThanOrEqual(25);
    expect(i.clients).toBeGreaterThanOrEqual(6);
  });

  it('March 2026 holds the worked example of the costs and result page', async () => {
    const march = sql`>= '2026-03-01T00:00:00-05:00'`;
    const april = sql`< '2026-04-01T00:00:00-05:00'`;
    const [sales] = await sql<{ total: number; tax: number }[]>`
      select sum(total)::float8 as total, sum(tax)::float8 as tax from fin_invoices
      where org_id = ${ORG_BUSINESS} and status <> 'void' and not shadowed
        and issued_at ${march} and issued_at ${april}`;
    expect(sales).toEqual({ total: 29_500, tax: 4_500 });
    const [stock] = await sql<{ used: number }[]>`
      select -sum(l.value_delta)::float8 as used from stk_ledger l
      join stk_entries e on e.id = l.entry_id and e.type = 'issue'
      where l.org_id = ${ORG_BUSINESS} and l.posted_at ${march} and l.posted_at ${april}`;
    expect(stock.used).toBe(8_000);
    const [costs] = await sql<{ total: number }[]>`
      select sum(amount)::float8 as total from fin_costs
      where org_id = ${ORG_BUSINESS} and voided_at is null and covers_from = '2026-03-01'`;
    expect(costs.total).toBe(9_703);
  });

  it('May 2026 holds the worked example of the result with sales from the till', async () => {
    const day = (date: string) => sql`(${date + 'T00:00:00-05:00'}::timestamptz)`;
    const on = async (date: string, next: string) => {
      const [row] = await sql<{ sales: number; used: number }[]>`select
        (select coalesce(sum(total), 0)::float8 from pos_tickets
          where org_id = ${ORG_BUSINESS} and voided_at is null
            and submitted_at >= ${day(date)} and submitted_at < ${day(next)}) as sales,
        (select -sum(l.value_delta)::float8 from stk_ledger l
          join stk_entries e on e.id = l.entry_id and e.type = 'issue'
          where l.org_id = ${ORG_BUSINESS}
            and l.posted_at >= ${day(date)} and l.posted_at < ${day(next)}) as used`;
      return row;
    };
    expect(await on('2026-05-12', '2026-05-13')).toEqual({ sales: 1_062, used: 250 });
    expect(await on('2026-05-14', '2026-05-15')).toEqual({ sales: 0, used: -20 });
  });

  it('re-running the seed is idempotent (zero new rows)', async () => {
    const before = await countAllSeededRows(sql);
    const second = await runSeed();
    expect(second.missing).toEqual([]);
    const after = await countAllSeededRows(sql);
    expect(after).toBe(before);
  }, 120_000);
});
