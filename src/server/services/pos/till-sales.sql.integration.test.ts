import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { configureCache, MemoryBackend } from '@minion-stack/cache';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { finSettings } from '$server/db/pg-finance-schema';
import { withOrgCore } from '$server/db/with-org-core';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import { validateMarkedLoopbackPostgres } from '../../../../scripts/qc/loopback-postgres';
import { createCost, resultForPeriod, setSalesSource } from '../finance-costs.service';
import { setPeriodLock } from '../pos.service';

const base = validateMarkedLoopbackPostgres(
  testDatabaseUrl(),
  process.env.REQUIRE_QA_NATIVE_POSTGRES,
  'REQUIRE_QA_NATIVE_POSTGRES',
);

// The migrations name public, so they run verbatim in an owned child database.
const database = `qc_till_sales_${randomUUID().replaceAll('-', '')}`;
const child = new URL(base.href);
child.pathname = `/${database}`;
const options = { max: 1, prepare: false, onnotice: () => {} } as const;
const admin = postgres(base.href, options);
const fixture = postgres(child.href, options);
const db = drizzle(fixture) as unknown as CoreCtx['db'];
const [ours, theirs, person] = [randomUUID(), randomUUID(), randomUUID()];
const ctx = (tenantId = ours): CoreCtx => ({ db, tenantId, profileId: person });
const actor = { id: person, name: 'Owner' };
let created = false;

beforeAll(async () => {
  await admin`create database ${admin(database)} template template0`;
  created = true;
  // Only the columns the read touches; types and nullability as in production.
  await fixture.unsafe(`
    create table public.fin_settings (
      org_id text primary key, currency text not null default 'PEN',
      tax_rate numeric not null default 0.18, timezone text not null default 'America/Lima',
      fx_base text not null default 'USD', fx_quote text not null default 'PEN',
      fx_mode text not null default 'auto', fx_manual_rate numeric, fx_auto_rate numeric,
      fx_source text, fx_updated_at timestamptz, updated_at timestamptz not null default now()
    );
    create table public.pos_period_locks (
      id uuid primary key default gen_random_uuid(), org_id text not null, period text not null,
      locked_by uuid, locked_at timestamptz not null default now(), note text, unique (org_id, period)
    );
    create table public.fin_invoices (
      id uuid primary key default gen_random_uuid(), org_id text not null, provider_ref text,
      client_id uuid, client_doc_number text, issued_at timestamptz, shadowed boolean not null default false,
      status text, currency text, total numeric, subtotal numeric, discount numeric, tax numeric
    );
    create table public.fin_invoice_items (invoice_id uuid, total numeric);
    create table public.stk_entries (id uuid primary key, org_id text not null, type text not null);
    create table public.stk_ledger (
      org_id text not null, entry_id uuid not null, value_delta numeric not null, posted_at timestamptz not null
    );
    create table public.pos_tickets (
      id uuid primary key default gen_random_uuid(), org_id text not null,
      status text not null default 'submitted', total numeric not null,
      currency text not null default 'PEN', invoice_provider_ref text,
      submitted_at timestamptz not null, voided_at timestamptz
    );
    create table public.pos_ticket_lines (
      ticket_id uuid not null, kind text not null, total numeric not null, plan_id uuid, redemption_id uuid
    );
    create table public.pos_payments (ticket_id uuid not null, method text not null, amount numeric not null);
    create table public.pos_client_ledger (
      org_id text not null, ticket_id uuid, kind text not null, amount numeric not null
    );
    create table public.doc_audit_log (
      id uuid default gen_random_uuid(), org_id text, ref_type text, ref_id uuid, actor_id uuid,
      actor_name text, simulation_role_key text, simulation_generation bigint, op text,
      changes jsonb, occurred_at timestamptz default clock_timestamp()
    );
    alter table public.pos_tickets enable row level security;
    alter table public.pos_tickets force row level security;
    create policy org on public.pos_tickets to app_ledger
      using (org_id = current_setting('app.current_org_id', true));
    insert into public.fin_settings (org_id) values ('${ours}');
    grant usage on schema public to app_ledger;
    grant select, insert, update on all tables in schema public to app_ledger;
  `);
  for (const migration of ['20261224120000_fin_costs', '20261224180000_fin_sales_source']) {
    const body = await readFile(
      new URL(`../../../../supabase/migrations/${migration}.sql`, import.meta.url),
      'utf8',
    );
    await fixture.begin(async (tx) => {
      await tx.unsafe(body);
    });
  }
  for (const orgId of [ours, theirs])
    await setSalesSource(
      ctx(orgId),
      { source: 'till', from: '2026-05', expected: [] },
      true,
      actor,
    );
});

beforeEach(async () => {
  configureCache({ backend: new MemoryBackend(), namespace: `till-sales-${randomUUID()}` });
  await fixture`truncate fin_invoices, stk_entries, stk_ledger, pos_tickets, pos_ticket_lines,
    pos_payments, pos_client_ledger, fin_costs`;
});

afterAll(async () => {
  await fixture.end({ timeout: 5 });
  try {
    if (created) await admin`drop database ${admin(database)} with (force)`;
  } finally {
    await admin.end({ timeout: 5 });
  }
});

const lima = (day: string, time = '12:00') => `${day}T${time}:00-05:00`;
const result = async (from: string, to = from, orgId = ours) => {
  configureCache({ backend: new MemoryBackend(), namespace: `till-sales-${randomUUID()}` });
  return resultForPeriod(ctx(orgId), { from, to }, 'business', {});
};

interface Sale {
  at?: string;
  org?: string;
  currency?: string;
  invoice?: string;
  payments?: [method: string, amount: number][];
  line?: { kind?: string; plan?: string; redemption?: string };
}
async function sell(total: number, sale: Sale = {}): Promise<string> {
  const [{ id }] = await fixture`
    insert into pos_tickets (org_id, total, currency, invoice_provider_ref, submitted_at)
    values (${sale.org ?? ours}, ${total}, ${sale.currency ?? 'PEN'}, ${sale.invoice ?? null},
      ${sale.at ?? lima('2026-05-12')}) returning id`;
  await fixture`
    insert into pos_ticket_lines (ticket_id, kind, total, plan_id, redemption_id)
    values (${id}, ${sale.line?.kind ?? 'product'}, ${total}, ${sale.line?.plan ?? null},
      ${sale.line?.redemption ?? null})`;
  for (const [method, amount] of sale.payments ?? [['cash', total]])
    await fixture`insert into pos_payments values (${id}, ${method}, ${amount})`;
  return id;
}
const cancel = (id: string, at = lima('2026-05-14')) =>
  fixture`update pos_tickets set status = 'void', voided_at = ${at} where id = ${id}`;

/** Like the till: the return is a new row on the same issue entry, on the day it happens. */
async function useMaterials(value: number, day: string, entry = randomUUID()) {
  await fixture`insert into stk_entries values (${entry}, ${ours}, 'issue') on conflict do nothing`;
  await fixture`insert into stk_ledger values (${ours}, ${entry}, ${-value}, ${lima(day)})`;
  return entry;
}

describe('till sales on PostgreSQL', () => {
  it('counts a sale once, however it was paid', async () => {
    await sell(118, {
      payments: [
        ['cash', 50],
        ['card', 68],
      ],
    });
    expect(await result('2026-05-12')).toMatchObject({ state: 'ready', sales: 118, tax: 18 });
  });

  it('counts a late evening sale on its local day, and the first and last moment of a month', async () => {
    await sell(100, { at: lima('2026-05-12', '23:30') });
    await sell(10, { at: lima('2026-05-01', '00:00') });
    await sell(1, { at: lima('2026-05-31', '23:59') });
    await sell(1000, { at: lima('2026-06-01', '00:00') });
    expect((await result('2026-05-12')).sales).toBe(100);
    expect((await result('2026-05-13')).sales).toBe(0);
    expect((await result('2026-05-01', '2026-05-31')).sales).toBe(111);
  });

  it.each(['cash back', 'store credit', 'the money is kept'])(
    'removes a cancelled sale when the refund is: %s',
    async (refund) => {
      const id = await sell(118);
      await sell(59);
      await cancel(id);
      if (refund === 'cash back')
        await fixture`insert into pos_payments values (${id}, 'cash', -118)`;
      if (refund === 'store credit')
        await fixture`insert into pos_client_ledger values (${ours}, ${id}, 'refund', 118)`;
      expect(await result('2026-05-12')).toMatchObject({
        sales: 59,
        tax: 9,
        cancelledTillSales: 1,
      });
      expect(await result('2026-05-14')).toMatchObject({ sales: 0, cancelledTillSales: 0 });
    },
  );

  it('counts store credit when it is spent, not when it is added', async () => {
    await fixture`insert into pos_client_ledger values (${ours}, null, 'topup', 200)`;
    expect((await result('2026-05-12')).sales).toBe(0);
    await sell(80, { payments: [['credit', 80]] });
    expect((await result('2026-05-12')).sales).toBe(80);
  });

  it('counts a package when it is sold and an instalment when it is paid', async () => {
    await sell(600, { line: { kind: 'product' } });
    await sell(0, { at: lima('2026-05-20'), line: { kind: 'service', redemption: randomUUID() } });
    const plan = randomUUID();
    await sell(40, { at: lima('2026-05-21'), line: { kind: 'custom', plan } });
    await sell(60, { at: lima('2026-06-21'), line: { kind: 'custom', plan } });
    expect((await result('2026-05-12')).sales).toBe(600);
    expect((await result('2026-05-20')).sales).toBe(0);
    expect((await result('2026-05-21')).sales).toBe(40);
    expect((await result('2026-06-21')).sales).toBe(60);
  });

  it('rounds the tax per sale, not on the sum of equal sales', async () => {
    for (let i = 0; i < 3; i++) await sell(10);
    // 1.53 each; on the sum it would be 4.58.
    expect(await result('2026-05-12')).toMatchObject({ sales: 30, tax: 4.59 });
  });

  it('leaves out a sale marked void without a void time', async () => {
    await sell(59);
    const id = await sell(118);
    await fixture`update pos_tickets set status = 'void' where id = ${id}`;
    expect(await result('2026-05-12')).toMatchObject({ sales: 59, tax: 9, cancelledTillSales: 1 });
  });

  it('shows a new sale together with its materials, without clearing the cache', async () => {
    await sell(118);
    await useMaterials(40, '2026-05-12');
    // From April, so the window also has a part that counts invoices.
    const read = async (from: string) =>
      resultForPeriod(ctx(), { from, to: '2026-05-31' }, 'business', {});
    expect(await read('2026-05-01')).toMatchObject({ sales: 118, materials: 40, result: 60 });
    expect(await read('2026-04-01')).toMatchObject({ sales: 118, materials: 40, result: 60 });
    await sell(118);
    await useMaterials(40, '2026-05-12');
    expect(await read('2026-05-01')).toMatchObject({ sales: 236, materials: 80, result: 120 });
    expect(await read('2026-04-01')).toMatchObject({ sales: 236, materials: 80, result: 120 });
  });

  it('leaves out and counts sales in another currency and invoices without a sale', async () => {
    await sell(118, { invoice: 'B001-1' });
    await sell(50, { currency: 'USD' });
    for (const [ref, status] of [
      ['B001-1', 'paid'],
      ['B001-2', 'paid'],
      ['B001-3', 'void'],
    ])
      await fixture`insert into fin_invoices (org_id, provider_ref, issued_at, status, currency, total, subtotal, discount, tax)
        values (${ours}, ${ref}, ${lima('2026-05-12')}, ${status}, 'PEN', 999, 999, 0, 0)`;
    expect(await result('2026-05-12')).toMatchObject({
      sales: 118,
      otherCurrencyTillSales: 1,
      unlinkedInvoices: 1,
    });
  });

  it('shows another organization none of these sales', async () => {
    await cancel(await sell(118));
    await sell(118);
    await sell(50, { currency: 'USD' });
    expect(await result('2026-05-12', '2026-05-12', theirs)).toMatchObject({
      sales: 0,
      cancelledTillSales: 0,
      otherCurrencyTillSales: 0,
    });
  });

  it('follows the worked example on both days, before and after the cancellation', async () => {
    const cost = {
      cadence: 'monthly' as const,
      coversFrom: '2026-05-01',
      coversTo: null,
      note: null,
    };
    await createCost(ctx(), { ...cost, typeId: 'rent', amount: 9300 }, actor);
    await createCost(ctx(), { ...cost, typeId: 'water', amount: 403 }, actor);
    for (const price of [590, 472]) await sell(price);
    const small = await sell(118);
    await useMaterials(230, '2026-05-12');
    const used = await useMaterials(20, '2026-05-12');
    const costs = { fixed: 300, variable: 13 };
    expect(await result('2026-05-12')).toMatchObject({
      sales: 1180,
      tax: 180,
      materials: 250,
      ...costs,
      result: 437,
    });
    expect(await result('2026-05-14')).toMatchObject({ sales: 0, ...costs, result: -313 });
    await cancel(small);
    await useMaterials(-20, '2026-05-14', used);
    expect(await result('2026-05-12')).toMatchObject({
      sales: 1062,
      tax: 162,
      materials: 250,
      ...costs,
      result: 337,
    });
    expect(await result('2026-05-14')).toMatchObject({
      sales: 0,
      tax: 0,
      materials: -20,
      ...costs,
      result: -293,
    });
  });

  it('does not change the source of a month that is being closed at the same moment', async () => {
    const closer = postgres(child.href, options);
    const closerDb = drizzle(closer) as unknown as CoreCtx['db'];
    const org = randomUUID();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let closing!: Promise<unknown>;
    // Closes May but does not commit until released.
    await new Promise<void>((closed, failed) => {
      closing = closerDb.transaction(async (tx) => {
        const scope = {
          db: { transaction: (work: (inner: unknown) => unknown) => work(tx) } as never,
          tenantId: org,
          profileId: person,
        };
        await setPeriodLock(scope, { period: '2026-05', locked: true, actor });
        closed();
        await held;
      });
      closing.catch(failed);
    });
    const change = setSalesSource(
      ctx(org),
      { source: 'till', from: '2026-05', expected: [] },
      true,
      actor,
    ).then(
      () => 'changed',
      (e: { code?: string }) => e.code,
    );
    try {
      const early = await Promise.race([
        change,
        new Promise((resolve) => setTimeout(() => resolve('waits'), 1500)),
      ]);
      expect(early).toBe('waits');
    } finally {
      release();
      await closing;
      await closer.end({ timeout: 5 });
    }
    expect(await change).toBe('period_locked');
    expect(await fixture`select 1 from fin_settings where org_id = ${org}`).toHaveLength(0);
  });

  it('keeps the choice out of the settings every page reads', async () => {
    const [stored] = await fixture`select sales_source from fin_settings where org_id = ${ours}`;
    expect(stored.sales_source).toEqual([{ from: '2026-05', source: 'till', taxRate: 0.18 }]);
    const [settings] = await withOrgCore(ctx(), (tx) => tx.select().from(finSettings));
    expect(Object.keys(settings)).not.toContain('salesSource');
  });
});
