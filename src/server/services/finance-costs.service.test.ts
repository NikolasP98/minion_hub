import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { configureCache, MemoryBackend } from '@minion-stack/cache';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The real service on a real (in-memory) Postgres with the real migration, as role app_ledger.
const db = new PGlite();
const orm = drizzle(db);
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (ctx: { tenantId: string }, work: (tx: unknown) => unknown) =>
    orm.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('app.current_org_id', ${ctx.tenantId}, true), set_config('role', 'app_ledger', true)`,
      );
      // postgres-js returns rows directly; PGlite wraps them.
      const execute = async (query: Parameters<typeof tx.execute>[0]) =>
        (await tx.execute(query)).rows;
      return work(
        new Proxy(tx, {
          get: (target, key) =>
            key === 'execute' ? execute : Reflect.get(target, key, target).bind(target),
        }),
      );
    }),
}));

import {
  costHistory,
  createCost,
  listCosts,
  resultForPeriod,
  saveCostTypes,
  setSalesSource,
  updateCost,
  voidCost,
  type CostInput,
} from './finance-costs.service';
import { financeSummary } from './finance.service';
import { DEFAULT_COST_TYPES } from '$lib/finance/cost-types';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const ctx = { db: {} as never, tenantId: ORG };
const other = { db: {} as never, tenantId: OTHER_ORG };
const actor = { id: '33333333-3333-4333-8333-333333333333', name: 'Owner' };
const MARCH = { from: '2026-03-01', to: '2026-03-31' };

const rent: CostInput = {
  typeId: 'rent',
  cadence: 'monthly',
  amount: 3100,
  coversFrom: '2026-03-01',
  coversTo: null,
  note: null,
};
const bill = (typeId: string, amount: number): CostInput => ({
  typeId,
  cadence: 'once',
  amount,
  coversFrom: '2026-03-01',
  coversTo: '2026-03-31',
  note: null,
});
const add = async (cost: CostInput, scope = ctx) => (await createCost(scope, cost, actor)).id;
const get = async (id: string, scope = ctx) =>
  (await listCosts(scope, { from: '2025-01-01', to: '2027-12-31' })).find((c) => c.id === id)!;
const stamp = async (id: string) => new Date((await get(id)).updatedAt);
const close = (month: string) =>
  db.query(`insert into pos_period_locks (org_id, period) values ($1, $2)`, [ORG, month]);
const result = (from: string, to = from, states = {}) =>
  resultForPeriod(ctx, { from, to }, 'business', states);

async function sale(day: string, total: number, tax: number, currency: string | null = 'PEN') {
  await db.query(
    `insert into fin_invoices (org_id, issued_at, status, currency, total, subtotal, discount, tax)
     values ($1, $2, 'paid', $3, $4, $4, 0, $5)`,
    [ORG, `${day}T12:00:00-05:00`, currency, total, tax],
  );
}
async function material(day: string, value: number) {
  await db.exec(`insert into stk_entries values ('issue', 'issue') on conflict do nothing`);
  await db.query(`insert into stk_ledger values ('issue', $1, $2, $3)`, [
    ORG,
    -value,
    `${day}T12:00:00-05:00`,
  ]);
}
async function ticket(day: string, ref: string | null, voided = false) {
  const at = `${day}T12:00:00-05:00`;
  await db.query(`insert into pos_tickets values ($1, $2, $3, $4, $5)`, [
    ORG,
    voided ? 'void' : 'submitted',
    ref,
    at,
    voided ? at : null,
  ]);
}

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 }); // PGlite is slow on a loaded machine.

beforeAll(async () => {
  await db.exec(`
    create role app_ledger; create role anon; create role authenticated;
    create table fin_settings (
      org_id text primary key, currency text not null default 'PEN',
      tax_rate numeric not null default 0.18, timezone text not null default 'America/Lima',
      fx_base text not null default 'USD', fx_quote text not null default 'PEN',
      fx_mode text not null default 'auto', fx_manual_rate numeric, fx_auto_rate numeric,
      fx_source text, fx_updated_at timestamptz, updated_at timestamptz not null default now()
    );
    create table pos_period_locks (id uuid default gen_random_uuid(), org_id text, period text,
      locked_by uuid, locked_at timestamptz default now(), note text);
    create table fin_invoices (
      id text primary key default gen_random_uuid()::text, org_id text, client_id text,
      client_doc_number text, issued_at timestamptz, shadowed boolean not null default false,
      status text, currency text, total numeric, subtotal numeric, discount numeric, tax numeric,
      provider_ref text
    );
    create table fin_invoice_items (invoice_id text, total numeric);
    create table stk_entries (id text primary key, type text);
    create table stk_ledger (entry_id text, org_id text, value_delta numeric, posted_at timestamptz);
    create table pos_tickets (org_id text, status text, invoice_provider_ref text,
      submitted_at timestamptz, voided_at timestamptz, total numeric not null default 118,
      currency text not null default 'PEN');
    create table doc_audit_log (
      id uuid default gen_random_uuid(), org_id text, ref_type text, ref_id uuid, actor_id uuid,
      actor_name text, simulation_role_key text, simulation_generation bigint, op text,
      changes jsonb, occurred_at timestamptz default clock_timestamp());
    create table doc_comments (
      id uuid default gen_random_uuid(), org_id text, ref_type text, ref_id uuid, kind text,
      body text, actor_id uuid, actor_name text, parent_id uuid, created_at timestamptz default now());
    grant usage on schema public to app_ledger;
    grant all on all tables in schema public to app_ledger;
  `);
  for (const migration of ['20261224120000_fin_costs', '20261224180000_fin_sales_source'])
    await db.exec(readFileSync(path.resolve(`supabase/migrations/${migration}.sql`), 'utf8'));
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-20T15:00:00Z') });
  configureCache({ backend: new MemoryBackend(), namespace: `finance-costs-${Math.random()}` });
  await db.exec(`truncate fin_costs, fin_settings, pos_period_locks, fin_invoices, stk_entries,
    stk_ledger, pos_tickets, doc_audit_log, doc_comments`);
});
afterEach(() => vi.useRealTimers());
afterAll(() => db.close());

describe('recording costs', () => {
  it('creates, changes and removes a cost, keeps the row and records each step', async () => {
    const id = await add({ ...rent, note: '  Shop  ' });
    expect(await get(id)).toMatchObject({ amount: 3100, currency: 'PEN', note: 'Shop' });
    vi.setSystemTime(new Date('2026-04-20T15:01:00Z'));
    await updateCost(ctx, id, { amount: 3200.5 }, await stamp(id), actor);
    expect(await get(id)).toMatchObject({ amount: 3200.5, voidedAt: null });
    vi.setSystemTime(new Date('2026-04-20T15:02:00Z'));
    await voidCost(ctx, id, actor);
    await voidCost(ctx, id, actor);
    expect(await get(id)).toMatchObject({ amount: 3200.5, counted: 0 });
    expect((await get(id)).voidedAt).not.toBeNull();
    const history = await costHistory(ctx, id);
    expect(history.map((h) => [h.kind, h.actorName])).toEqual([
      ['void', 'Owner'],
      ['update', 'Owner'],
      ['create', 'Owner'],
    ]);
    expect(history[1].changes).toEqual([
      { field: 'amount', label: 'amount', old: '3100.00', new: '3200.50' },
    ]);
  });

  it('takes the currency from the settings, never from the caller', async () => {
    await db.query(`insert into fin_settings (org_id, currency) values ($1, 'USD')`, [ORG]);
    const id = await add({ ...rent, currency: 'EUR' } as CostInput);
    expect((await get(id)).currency).toBe('USD');
  });

  it.each<[string, Partial<CostInput>]>([
    ['zero', { amount: 0 }],
    ['negative', { amount: -5 }],
    ['three decimals', { amount: 1.005 }],
    ['not a number', { amount: Number.NaN }],
    ['too large', { amount: 1_000_000_000 }],
    ['an impossible day', { coversFrom: '2026-02-30' }],
    ['a month that starts on the 2nd', { coversFrom: '2026-03-02' }],
    ['a month that ends early', { coversTo: '2026-03-30' }],
    ['days in reverse', { coversTo: '2026-02-28' }],
    ['a one-time cost without an end', { cadence: 'once' }],
    ['more than 366 days', { cadence: 'once', coversTo: '2027-03-02' }],
    ['an unknown type', { typeId: 'nope' }],
    ['a note over 500 characters', { note: 'x'.repeat(501) }],
  ])('refuses %s', async (_name, change) => {
    await expect(createCost(ctx, { ...rent, ...change }, actor)).rejects.toMatchObject({
      code: 'invalid_cost',
    });
  });

  it('accepts exactly 366 days', async () => {
    await expect(add({ ...bill('water', 1), coversTo: '2027-03-01' })).resolves.toBeTruthy();
  });

  it('refuses a stale change and a change to a removed cost', async () => {
    const id = await add(rent);
    const old = await stamp(id);
    await updateCost(ctx, id, { amount: 1 }, old, actor);
    await expect(updateCost(ctx, id, { amount: 2 }, old, actor)).rejects.toMatchObject({
      code: 'stale',
    });
    expect((await get(id)).amount).toBe(1);
    await voidCost(ctx, id, actor);
    await expect(updateCost(ctx, id, { amount: 2 }, await stamp(id), actor)).rejects.toMatchObject({
      code: 'stale',
    });
  });

  it("answers not found for another organization's cost", async () => {
    const id = await add(rent);
    const missing = { code: 'not_found' };
    await expect(updateCost(other, id, { amount: 2 }, new Date(), actor)).rejects.toMatchObject(
      missing,
    );
    await expect(voidCost(other, id, actor)).rejects.toMatchObject(missing);
    await expect(costHistory(other, id)).rejects.toMatchObject(missing);
    expect(await listCosts(other, MARCH)).toEqual([]);
  });
});

describe('closed months', () => {
  const locked = { code: 'period_locked', month: '2026-03' };

  it('refuses a new, changed or removed cost in a closed month, from its first day', async () => {
    const id = await add(rent);
    const firstDay = { ...bill('water', 5), coversTo: '2026-03-01' };
    const firstDayId = await add(firstDay);
    await close('2026-03');
    await expect(add(firstDay)).rejects.toMatchObject(locked);
    await expect(voidCost(ctx, firstDayId, actor)).rejects.toMatchObject(locked);
    await expect(voidCost(ctx, id, actor)).rejects.toMatchObject(locked);
    for (const patch of [{ amount: 9 }, { typeId: 'water' }])
      await expect(updateCost(ctx, id, patch, await stamp(id), actor)).rejects.toMatchObject(
        locked,
      );
    expect((await get(id)).amount).toBe(3100);
  });

  it('lets a cost end on the last closed day, then start again with a new amount', async () => {
    const id = await add(rent);
    await close('2026-03');
    await updateCost(ctx, id, { coversTo: '2026-03-31' }, await stamp(id), actor);
    await add({ ...rent, amount: 3500, coversFrom: '2026-04-01' });
    expect((await result('2026-03-01', '2026-04-20')).fixed).toBe(3100 + 2333.33);
  });

  it('does not mistake 1 March for February, or 1 April for March', async () => {
    await close('2026-02');
    await expect(add({ ...bill('water', 5), coversTo: '2026-03-01' })).resolves.toBeTruthy();
    await close('2026-03');
    await expect(
      add({ ...bill('water', 5), coversFrom: '2026-04-01', coversTo: '2026-04-01' }),
    ).resolves.toBeTruthy();
  });

  it('lets the note change and refuses a kind change of a counted type', async () => {
    const id = await add(rent);
    await close('2026-03');
    await updateCost(ctx, id, { note: 'paid' }, await stamp(id), actor);
    const flipped = DEFAULT_COST_TYPES.map((type) =>
      type.id === 'rent' ? { ...type, kind: 'variable' as const } : type,
    );
    await expect(saveCostTypes(ctx, DEFAULT_COST_TYPES, flipped, actor)).rejects.toMatchObject(
      locked,
    );
  });
});

describe('cost types', () => {
  it('renames, adds and switches off; costs of a switched-off type still count', async () => {
    await add(rent);
    const saved = await saveCostTypes(
      ctx,
      DEFAULT_COST_TYPES,
      [
        ...DEFAULT_COST_TYPES.map((type) => ({ ...type, enabled: type.id !== 'rent' })),
        { label: ' Internet ', kind: 'fixed', enabled: true },
      ],
      actor,
    );
    const internet = saved.find((type) => type.label === 'Internet')!;
    await add({ ...rent, typeId: internet.id, amount: 100 });
    await expect(add(rent)).rejects.toMatchObject({ code: 'invalid_cost' });
    const march = await result('2026-03-01', '2026-03-31');
    expect(march.fixed).toBe(3200);
    expect(march.coverage.map((type) => type.id)).not.toContain('rent');
    const log = await db.query(
      `select ref_id from doc_audit_log where ref_type = 'fin_cost_types'`,
    );
    expect(log.rows).toEqual([{ ref_id: ORG }]);
    await saveCostTypes(ctx, saved, saved, actor);
    expect(
      (await db.query(`select 1 from doc_audit_log where ref_type = 'fin_cost_types'`)).rows,
    ).toHaveLength(1);
  });

  it('refuses a list that someone else changed after it was opened', async () => {
    const internet = { label: 'Internet', kind: 'fixed' as const, enabled: true };
    const saved = await saveCostTypes(
      ctx,
      DEFAULT_COST_TYPES,
      [...DEFAULT_COST_TYPES, internet],
      actor,
    );
    await expect(
      saveCostTypes(ctx, DEFAULT_COST_TYPES, DEFAULT_COST_TYPES, actor),
    ).rejects.toMatchObject({ code: 'stale' });
    // Internet is still there, so a save from the current list goes through.
    await expect(saveCostTypes(ctx, saved, saved, actor)).resolves.toEqual(saved);
  });

  it('refuses to remove a type in use, even when its only cost was removed', async () => {
    const id = await add(rent);
    await voidCost(ctx, id, actor);
    await expect(
      saveCostTypes(
        ctx,
        DEFAULT_COST_TYPES,
        DEFAULT_COST_TYPES.filter((type) => type.id !== 'rent'),
        actor,
      ),
    ).rejects.toMatchObject({ code: 'type_in_use' });
  });

  it.each([
    ['an empty list', []],
    ['a new type without a name', [{ label: ' ', kind: 'fixed' as const, enabled: true }]],
    ['an unknown id', [{ id: 'x', label: 'X', kind: 'fixed' as const, enabled: true }]],
    ['the same type twice', [DEFAULT_COST_TYPES[0], DEFAULT_COST_TYPES[0]]],
  ])('refuses %s', async (_name, types) => {
    await expect(saveCostTypes(ctx, DEFAULT_COST_TYPES, types, actor)).rejects.toMatchObject({
      code: 'invalid_types',
    });
  });
});

describe('the result of a period', () => {
  async function workedExample() {
    await add(rent);
    await add({ ...rent, typeId: 'salaries', amount: 6200 });
    await add(bill('electricity', 310));
    await add(bill('water', 93));
    await sale('2026-03-12', 1180, 180);
    await material('2026-03-12', 250);
    await sale('2026-03-20', 28_320, 4320);
    await material('2026-03-20', 7750);
  }

  it('follows the worked example for a day, a month and a day without sales', async () => {
    await workedExample();
    expect(await result('2026-03-12')).toMatchObject({
      state: 'ready',
      sales: 1180,
      tax: 180,
      materials: 250,
      fixed: 300,
      variable: 13,
      result: 437,
      stillToCome: 0,
      days: 1,
    });
    expect(await result('2026-03-01', '2026-03-31')).toMatchObject({
      sales: 29_500,
      tax: 4500,
      materials: 8000,
      fixed: 9300,
      variable: 403,
      result: 7297,
    });
    expect(await result('2026-03-15')).toMatchObject({ sales: 0, result: -313 });
  });

  it('counts costs up to today and shows the rest as still to come', async () => {
    await workedExample();
    // Still 12 March in Lima, already 13 March in UTC.
    vi.setSystemTime(new Date('2026-03-13T03:00:00Z'));
    const march = await result('2026-03-01', '2026-03-31');
    expect(march.fixed + march.variable).toBe(3756);
    expect(march.stillToCome).toBe(5947);
    const april = await result('2026-04-01', '2026-04-30');
    expect(april).toMatchObject({ state: 'future', fixed: 0, stillToCome: 9300 });
  });

  it('says how many days have a cost, without Other', async () => {
    await sale('2026-03-12', 1, 0);
    await add({ ...bill('rent', 20), coversTo: '2026-03-20' });
    expect((await result('2026-03-01', '2026-03-31')).coverage).toEqual([
      { id: 'rent', label: '', days: 20 },
      { id: 'salaries', label: '', days: 0 },
      { id: 'electricity', label: '', days: 0 },
      { id: 'water', label: '', days: 0 },
    ]);
  });

  it('leaves out and lists a cost in another currency', async () => {
    await sale('2026-03-12', 100, 0);
    await add(rent);
    await db.exec(`update fin_costs set currency = 'USD'`);
    const march = await result('2026-03-01', '2026-03-31');
    expect(march).toMatchObject({ fixed: 0, result: 100 });
    expect(march.costs).toMatchObject([{ currency: 'USD', counted: 0 }]);
    expect(march.coverage[0].days).toBe(0);
  });

  it('warns about invoices in another currency; an empty one is the organization’s', async () => {
    await sale('2026-03-12', 100, 0, null);
    expect((await result('2026-03-12')).otherInvoiceCurrencies).toEqual([]);
    await sale('2026-03-13', 100, 0, 'USD');
    expect((await result('2026-03-13')).otherInvoiceCurrencies).toEqual(['USD']);
  });

  it('counts till sales without an invoice and voided till sales', async () => {
    await sale('2026-03-12', 100, 0);
    await ticket('2026-03-12', null);
    await ticket('2026-03-12', 'B001-1');
    await ticket('2026-03-12', null, true);
    await ticket('2026-03-13', null);
    expect(await result('2026-03-12')).toMatchObject({ unlinkedTillSales: 1, voidedTillSales: 1 });
  });

  it('says that materials are not counted when Stock is off', async () => {
    await workedExample();
    expect(await result('2026-03-12', '2026-03-12', { stock: false })).toMatchObject({
      materials: null,
      result: 687,
    });
  });

  it('gives no result when Finances holds no invoice', async () => {
    await add(rent);
    expect((await result('2026-03-12')).state).toBe('no_sales_source');
  });
});

it('leaves the finance summary other screens read exactly as it was', async () => {
  await sale('2026-03-12', 1180, 180);
  await material('2026-03-12', 250);
  const window = { from: '2026-03-01T05:00:00.000Z', to: '2026-04-01T05:00:00.000Z' };
  const read = () => financeSummary(ctx, { ...window, bucket: 'month' });
  const before = await read();
  expect(before).toMatchObject({ totalNet: 1180, totalCogs: 250 });
  await add(rent);
  configureCache({ backend: new MemoryBackend(), namespace: `finance-costs-${Math.random()}` });
  expect(await read()).toEqual(before);
});

describe('the source of sales', () => {
  const TILL = { from: '2026-03', source: 'till' as const, taxRate: 0.18 };
  const choose = (
    source: 'till' | 'invoices',
    from: string,
    expected: Parameters<typeof setSalesSource>[1]['expected'] = [],
    tillOn = true,
  ) => setSalesSource(ctx, { source, from, expected }, tillOn, actor);
  const audits = async () =>
    (await db.query(`select changes from doc_audit_log where ref_type = 'fin_sales_source'`)).rows;

  /** Invoiced and rung up, in February and in March. */
  async function bothSources() {
    await sale('2026-02-10', 590, 90);
    await sale('2026-03-12', 1000, 152.54);
    await ticket('2026-02-10', null);
    await ticket('2026-03-12', null);
    await material('2026-02-10', 5);
    await material('2026-03-12', 7);
  }

  it('changes nothing for an organization that chooses nothing', async () => {
    await bothSources();
    await add(rent);
    const before = await result('2026-02-01', '2026-03-31');
    expect(before).toMatchObject({
      sales: 1590,
      tax: 242.54,
      materials: 12,
      result: 1590 - 242.54 - 12 - 3100,
      unlinkedTillSales: 2,
      cancelledTillSales: 0,
      unlinkedInvoices: 0,
      salesSource: [],
      parts: [{ from: '2026-02-01', to: '2026-03-31', source: 'invoices' }],
    });
    // Another organization's choice is not this one's.
    await setSalesSource(other, { source: 'till', from: '2026-02', expected: [] }, true, actor);
    expect(await result('2026-02-01', '2026-03-31')).toEqual(before);
  });

  it('reads only the till in a till month and only the invoices before it', async () => {
    await bothSources();
    expect(await choose('till', '2026-03')).toEqual([TILL]);
    expect(await result('2026-03-12')).toMatchObject({
      sales: 118,
      tax: 18,
      materials: 7,
      result: 93,
      unlinkedTillSales: 0,
      unlinkedInvoices: 1,
    });
    expect(await result('2026-02-10')).toMatchObject({ sales: 590, tax: 90, result: 495 });
  });

  it('adds both sources over a change, with the materials once', async () => {
    await bothSources();
    await choose('till', '2026-03');
    expect(await result('2026-02-01', '2026-03-31')).toMatchObject({
      sales: 708,
      tax: 108,
      materials: 12,
      result: 588,
      unlinkedTillSales: 1,
      unlinkedInvoices: 1,
      parts: [
        { from: '2026-02-01', to: '2026-02-28', source: 'invoices' },
        { from: '2026-03-01', to: '2026-03-31', source: 'till', taxRate: 0.18 },
      ],
    });
  });

  it('gives a business without invoices its result, and 0.00 on a day without sales', async () => {
    await ticket('2026-03-12', null);
    await add(rent);
    expect((await result('2026-03-12')).state).toBe('no_sales_source');
    await choose('till', '2026-03');
    expect(await result('2026-03-12')).toMatchObject({ state: 'ready', sales: 118, result: 0 });
    expect(await result('2026-03-15')).toMatchObject({ state: 'ready', sales: 0, result: -100 });
    expect((await result('2026-02-01', '2026-03-31')).state).toBe('no_sales_source');
  });

  it('shows no result for a till month while the till is off', async () => {
    await bothSources();
    await expect(choose('till', '2026-03', [], false)).rejects.toMatchObject({ code: 'till_off' });
    await choose('till', '2026-03');
    expect((await result('2026-03-12', '2026-03-12', { pos: false })).state).toBe('till_off');
    expect((await result('2026-02-10', '2026-02-10', { pos: false })).state).toBe('ready');
    await expect(choose('invoices', '2026-03', [TILL], false)).resolves.toEqual([]);
  });

  it('refuses a choice that changes a closed month, and names it', async () => {
    await close('2026-03');
    await expect(choose('till', '2026-02')).rejects.toMatchObject({
      code: 'period_locked',
      month: '2026-03',
    });
    expect(await audits()).toEqual([]);
    const april = { ...TILL, from: '2026-04' };
    await expect(choose('till', '2026-04')).resolves.toEqual([april]);
  });

  it('refuses a choice over a list that changed in the meantime', async () => {
    await choose('till', '2026-03');
    await expect(choose('invoices', '2026-04')).rejects.toMatchObject({ code: 'stale' });
    expect((await result('2026-04-01')).salesSource).toEqual([TILL]);
  });

  it('takes the next month at most, in the time zone of the organization', async () => {
    // Still April in Lima, already May in UTC.
    vi.setSystemTime(new Date('2026-05-01T03:00:00Z'));
    const invalid = { code: 'invalid_source' };
    for (const month of ['2026-06', '2026-13', '2026-3', ''])
      await expect(choose('till', month)).rejects.toMatchObject(invalid);
    await expect(choose('till', '2026-05')).resolves.toHaveLength(1);
  });

  it('keeps the tax rate of the choice, with or without a settings row', async () => {
    await ticket('2026-03-12', null);
    await choose('till', '2026-03');
    await db.query(`update fin_settings set tax_rate = 0`);
    expect(await result('2026-03-12')).toMatchObject({ tax: 18, taxRate: 0 });
    await choose('till', '2026-03', [TILL]);
    expect((await result('2026-03-12')).tax).toBe(0);
  });

  it('records who chose, before and after, and nothing for the same choice', async () => {
    await choose('till', '2026-03');
    await choose('till', '2026-04', [TILL]);
    await choose('invoices', '2026-03', [TILL]);
    expect(await audits()).toEqual([
      { changes: [{ field: 'salesSource', label: 'salesSource', old: [], new: [TILL] }] },
      { changes: [{ field: 'salesSource', label: 'salesSource', old: [TILL], new: [] }] },
    ]);
    const { rows } = await db.query(`select sales_source from fin_settings`);
    expect(rows).toEqual([{ sales_source: null }]);
  });

  it('fails on a stored value it cannot read', async () => {
    await db.query(`insert into fin_settings (org_id, sales_source) values ($1, '["till"]')`, [
      ORG,
    ]);
    await expect(result('2026-03-12')).rejects.toThrow('sales source');
  });
});
