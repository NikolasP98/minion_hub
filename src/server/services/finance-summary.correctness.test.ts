import { PGlite } from '@electric-sql/pglite';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { finSettings } from '../db/pg-finance-schema';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureCache, MemoryBackend } from '@minion-stack/cache';

const fixture = vi.hoisted(() => ({
  query: null as null | ((sql: string, params: unknown[]) => Promise<unknown[]>),
  queryCount: 0,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCoreTransaction: (_ctx: unknown, tx: unknown, work: (scoped: unknown) => unknown) =>
    work(tx),
  withOrgCore: async (_ctx: unknown, work: (tx: unknown) => unknown) => {
    const orm = drizzle(db);
    return work({
      select: orm.select.bind(orm),
      execute: (statement: Parameters<PgDialect['sqlToQuery']>[0]) => {
        const query = new PgDialect().sqlToQuery(statement);
        return fixture.query!(query.sql, query.params);
      },
    });
  },
}));
// Only identity is supplied by the fixture; the route reads settings and aggregates real SQL.
vi.mock('../../routes/api/gateway/_shared/action-auth', () => ({
  requireAssistantCapability: async () => ({ ctx, capabilities: { fieldLevel: () => 99 } }),
}));
vi.mock('./modules.service', () => ({ bothEnabled: async () => true }));
vi.mock('./crm-settings.service', () => ({
  resolveDepositRule: async () => ({ keywords: ['reserva'], label: 'Deposit' }),
}));

import {
  clientRevenueRows,
  financeSummary,
  getFinSettings,
  revenueSeries,
  topClients,
  topProducts,
} from './finance.service';
import {
  CONTACT_PARTY,
  contactFinanceSummary,
  contactInvoiceClassSql,
  rankCustomers,
} from './crm-finance.service';
import { sql } from 'drizzle-orm';
import { parseAssistantPeriod } from './assistant-period';
import { GET } from '../../routes/api/gateway/query/finance/+server';

const db = new PGlite();
const ctx = {
  db: {
    transaction: (work: (tx: unknown) => Promise<unknown>) =>
      drizzle(db).transaction((pg) =>
        work({
          execute: async (statement: Parameters<PgDialect['sqlToQuery']>[0]) =>
            (await pg.execute(statement)).rows,
        }),
      ),
  } as never,
  tenantId: 'finance-summary-fixture',
};
const period = { from: null, to: null, bucket: 'month' as const };

beforeAll(async () => {
  fixture.query = async (sql, params) => {
    fixture.queryCount++;
    return (await db.query(sql, params)).rows;
  };
  await db.exec(`
    create table fin_invoices (
      id text primary key default gen_random_uuid()::text, client_name text, document_id text,
      org_id text, client_id text, client_doc_number text, issued_at timestamptz,
      shadowed boolean not null default false, status text, currency text,
      total numeric, subtotal numeric, discount numeric, tax numeric
    );
    create table fin_invoice_items (invoice_id text, product_id text, code text, description text, total numeric, quantity numeric);
    create table fin_products (id text primary key, org_id text, name text);
    create table fin_clients (id text primary key, org_id text, party_id text);
    create table crm_contacts (id text primary key, party_id text, org_id text, display_name text, deleted_at timestamptz, created_at timestamptz default now());
    create table stk_cost_activations (org_id text not null);
    create table stk_entries (id text primary key, type text);
    create table stk_ledger (entry_id text, org_id text, value_delta numeric, posted_at timestamptz);
    select set_config('app.current_org_id', 'finance-summary-fixture', false);
  `);
  const settings = getTableConfig(finSettings);
  await db.exec(
    `CREATE TABLE "${settings.name}" (${settings.columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(',')})`,
  );
});

beforeEach(async () => {
  fixture.queryCount = 0;
  configureCache({ backend: new MemoryBackend(), namespace: 'finance-summary-correctness' });
  await db.exec("SET TIME ZONE 'UTC'");
  await db.exec(
    'truncate fin_invoices, fin_invoice_items, fin_products, fin_clients, crm_contacts, stk_entries, stk_ledger, fin_settings;',
  );
  await db.query(
    `INSERT INTO fin_settings(org_id,currency,tax_rate,timezone,fx_base,fx_quote,fx_mode)
    VALUES ($1,'PEN',0.18,'America/Lima','USD','PEN','auto')`,
    [ctx.tenantId],
  );
});
afterAll(async () => {
  await db.close();
});

async function invoice(client: string, status: string, amount: number, issued = '2026-01-10') {
  await db.query(
    `insert into fin_invoices (org_id,client_id,issued_at,status,currency,total,subtotal,discount,tax) values ($1,$2,$3,$4,'PEN',$5,$5,0,0)`,
    [ctx.tenantId, client, issued, status, amount],
  );
}
async function cost(amount: number, posted = '2026-01-10') {
  await db.exec(`insert into stk_entries values ('issue', 'issue') on conflict do nothing`);
  await db.query("insert into stk_ledger values ('issue', $1, $2, $3)", [
    ctx.tenantId,
    -amount,
    posted,
  ]);
}

function recordApiEvidence(name: string, result: unknown) {
  const directory = process.env.HUB_TEST_EVIDENCE_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, name + '.json'), JSON.stringify(result, null, 2) + '\n');
}

it('stays the same when the result page takes its sales from the till', async () => {
  await invoice('a', 'paid', 100);
  await cost(10);
  const read = () =>
    Promise.all([financeSummary(ctx, period), revenueSeries(ctx, period), getFinSettings(ctx)]);
  const before = await read();
  await db.exec(
    `alter table fin_settings add column sales_source jsonb;
     update fin_settings set sales_source = '[{"from":"2026-01","source":"till","taxRate":0.18}]'`,
  );
  try {
    configureCache({ backend: new MemoryBackend(), namespace: 'finance-summary-till' });
    expect(await read()).toEqual(before);
    expect(before[0]).toMatchObject({ totalNet: 100, totalCogs: 10 });
  } finally {
    await db.exec('alter table fin_settings drop column sales_source');
  }
});

describe('assistant finance Request/Response through persisted settings and SQL', () => {
  it.each([
    { from: '2030-01-07', to: '2030-01-07', bucket: 'day', label: '2030-01-07' },
    { from: '2030-01-01', to: '2030-01-31', bucket: 'month', label: '2030-01-01' },
  ])(
    'returns business-local $bucket buckets with matching summary revenue and cost',
    async ({ from, to, bucket, label }) => {
      const query = `from=${from}&to=${to}&bucket=${bucket}`;
      const { period: window } = parseAssistantPeriod(
        new URL('https://fixture.invalid/?' + query),
        'America/Lima',
      );
      await invoice(
        'excluded-before',
        'paid',
        1000,
        new Date(Date.parse(window.from!) - 1).toISOString(),
      );
      await invoice('first', 'paid', 10, window.from!);
      await invoice(
        'last',
        'paid',
        100,
        new Date(Date.parse(window.to!) - 3 * 3_600_000).toISOString(),
      );
      await invoice('excluded-after', 'paid', 1000, window.to!);
      await cost(20, window.from!);
      await cost(40, new Date(Date.parse(window.to!) - 2 * 3_600_000).toISOString());
      await cost(1000, window.to!);
      const response = await GET({
        locals: {},
        url: new URL('https://fixture.invalid/api/gateway/query/finance?' + query),
      } as never);
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.period).toEqual(window);
      expect(body.periodSemantics).toMatchObject({
        timezone: 'America/Lima',
        mode: 'explicit-days',
      });
      expect(body.series).toMatchObject([{ bucket: label, revenue: 110, opCost: 60, invoices: 2 }]);
      expect(body.series).toHaveLength(1);
      expect(body.summary).toMatchObject({ totalNet: 110, totalCogs: 60, netRevenue: 50 });
      recordApiEvidence('finance-api-' + bucket, {
        boundary:
          'Real Request/Response handler, settings read, parser and finance SQL on in-memory PGlite; synthetic identity. No HTTP server or native RLS qualification.',
        request: 'GET /api/gateway/query/finance?' + query,
        settings: (await db.query('SELECT org_id,timezone FROM fin_settings')).rows,
        invoices: (
          await db.query('SELECT client_id,issued_at,total FROM fin_invoices ORDER BY issued_at')
        ).rows,
        costs: (await db.query('SELECT posted_at,value_delta FROM stk_ledger ORDER BY posted_at'))
          .rows,
        response: { status: response.status, body },
      });
    },
  );
});

describe('assistant finance series calendar buckets on a real SQL engine', () => {
  it.each([
    { from: '2030-01-07', to: '2030-01-07', bucket: 'day', label: '2030-01-07' },
    { from: '2030-01-01', to: '2030-01-31', bucket: 'month', label: '2030-01-01' },
  ])(
    'filters and groups revenue and cost in the business $bucket',
    async ({ from, to, bucket, label }) => {
      const { period } = parseAssistantPeriod(
        new URL(`https://fixture.invalid/?from=${from}&to=${to}&bucket=${bucket}`),
        'America/Lima',
      );
      const lower = Date.parse(period.from!);
      const upper = Date.parse(period.to!);
      await invoice('before', 'paid', 1000, new Date(lower - 1).toISOString());
      await invoice('first', 'paid', 10, period.from!);
      await invoice('last', 'paid', 100, new Date(upper - 3 * 3_600_000).toISOString());
      await invoice('after', 'paid', 1000, period.to!);
      await cost(1000, new Date(lower - 1).toISOString());
      await cost(20, period.from!);
      await cost(40, new Date(upper - 2 * 3_600_000).toISOString());
      await cost(1000, period.to!);
      const result = await revenueSeries(ctx, period, 'business', {}, { timezone: 'America/Lima' });
      expect(result).toEqual([
        {
          bucket: label,
          invoices: 2,
          revenue: 110,
          discount: 0,
          gross: 110,
          voided: 0,
          tax: 0,
          opCost: 60,
        },
      ]);
    },
  );

  it.each(['day', 'month'] as const)(
    'separates %s timezone caches while retaining session-timezone defaults',
    async (bucket) => {
      await invoice('boundary', 'paid', 100, '2030-02-01T02:00:00Z');
      await cost(40, '2030-02-01T03:00:00Z');
      const p = { from: null, to: null, bucket };
      const lima = await revenueSeries(ctx, p, 'business', {}, { timezone: 'America/Lima' });
      const utc = await revenueSeries(ctx, p, 'business', {}, { timezone: 'UTC' });
      await db.exec("SET TIME ZONE 'Asia/Tokyo'");
      const legacy = await revenueSeries(ctx, p, 'business');
      expect(lima).toEqual([
        {
          bucket: bucket === 'day' ? '2030-01-31' : '2030-01-01',
          invoices: 1,
          revenue: 100,
          discount: 0,
          gross: 100,
          voided: 0,
          tax: 0,
          opCost: 40,
        },
      ]);
      expect(utc).toEqual([
        {
          bucket: '2030-02-01',
          invoices: 1,
          revenue: 100,
          discount: 0,
          gross: 100,
          voided: 0,
          tax: 0,
          opCost: 40,
        },
      ]);
      expect(legacy).toEqual(utc);
      expect(fixture.queryCount).toBe(3);
      expect(await revenueSeries(ctx, p, 'business', {}, { timezone: 'America/Lima' })).toEqual(
        lima,
      );
      expect(await revenueSeries(ctx, p, 'business', {}, { timezone: 'UTC' })).toEqual(utc);
      expect(await revenueSeries(ctx, p, 'business')).toEqual(legacy);
      expect(fixture.queryCount).toBe(3);
      recordApiEvidence('finance-cache-' + bucket, {
        boundary: 'Production revenueSeries SQL and MemoryBackend cache on in-memory PGlite.',
        instant: '2030-02-01T02:00:00Z',
        lima,
        utc,
        legacy,
        sqlExecutionsAfterFirstReads: 3,
        sqlExecutionsAfterRepeatReads: fixture.queryCount,
      });
    },
  );

  it('retains the session calendar for callers without an explicit timezone', async () => {
    await invoice('boundary', 'paid', 100, '2030-02-01T02:00:00Z');
    await cost(40, '2030-02-01T03:00:00Z');
    await db.exec("SET TIME ZONE 'America/Lima'");
    const result = await revenueSeries(ctx, { from: null, to: null, bucket: 'day' }, 'business');
    expect(result).toMatchObject([{ bucket: '2030-01-31', revenue: 100, opCost: 40 }]);
  });

  it('rejects invalid explicit timezones before SQL or cache access', () => {
    expect(() => revenueSeries(ctx, period, 'business', {}, { timezone: 'Invalid/Zone' })).toThrow(
      RangeError,
    );
    expect(fixture.queryCount).toBe(0);
  });
});

describe('finance summary populations and cache on a real SQL engine', () => {
  it('keeps losses signed instead of reporting break-even', async () => {
    await invoice('live', 'paid', 100);
    await cost(150);
    const result = await financeSummary(ctx, period, 'business');
    expect(result.netRevenue).toBe(-50);
    expect(result.marginRate).toBe(-0.5);
  });

  it.each([false, true])(
    'recomputes summary and series after stock visibility changes from %s',
    async (initial) => {
      await invoice('live', 'paid', 100);
      await cost(40);
      const firstKind = initial ? 'business' : 'personal';
      const nextKind = initial ? 'personal' : 'business';
      const first = await financeSummary(ctx, period, firstKind);
      const firstSeries = await revenueSeries(ctx, period, firstKind);
      const next = await financeSummary(ctx, period, nextKind);
      const nextSeries = await revenueSeries(ctx, period, nextKind);
      expect(first.totalCogs).toBe(initial ? 40 : 0);
      expect(next.totalCogs).toBe(initial ? 0 : 40);
      expect(firstSeries[0].opCost).toBe(initial ? 40 : 0);
      expect(nextSeries[0].opCost).toBe(initial ? 0 : 40);
    },
  );

  it('uses live invoices for sales and clients, and all documents for void rate', async () => {
    await invoice('live', 'paid', 100);
    await invoice('void-only', 'void', 900);
    const result = await financeSummary(ctx, period, 'personal');
    expect(result).toMatchObject({
      invoiceCount: 1,
      uniqueClients: 1,
      newClients: 1,
      avgTicket: 100,
      voidCount: 1,
      voidRate: 0.5,
    });
    const series = await revenueSeries(ctx, period, 'personal');
    expect(series[0]).toMatchObject({ invoices: 1, revenue: 100, gross: 100, voided: 900 });
  });

  it('counts a client as new at their first live invoice, even with an earlier void', async () => {
    await invoice('customer', 'void', 100, '2025-12-10');
    await invoice('customer', 'paid', 100);
    const result = await financeSummary(
      ctx,
      { ...period, from: '2026-01-01', to: '2026-02-01' },
      'personal',
    );
    expect(result.newClients).toBe(1);
  });

  it('excludes void-only customers and products from every economic ranking', async () => {
    await invoice('live', 'paid', 100);
    await invoice('void-only', 'void', 900);
    await invoice('live', 'void', 800);
    await db.exec(`
      insert into fin_clients values ('live','finance-summary-fixture','party-live'), ('void-only','finance-summary-fixture','party-void');
      insert into crm_contacts (id,party_id,org_id,display_name) values ('contact-live','party-live','finance-summary-fixture','Live'), ('contact-void','party-void','finance-summary-fixture','Void');
      insert into fin_invoice_items (invoice_id,code,description,total,quantity)
        select id, case when status='void' then 'VOID' else 'LIVE' end,
          case when status='void' then 'Voided procedure' else 'Live procedure' end,total,1 from fin_invoices;
    `);
    expect((await clientRevenueRows(ctx)).map((r) => [r.docNumber, r.revenue, r.invoices])).toEqual(
      [['live', 100, 1]],
    );
    expect((await topClients(ctx, period)).map((r) => [r.docNumber, r.revenue])).toEqual([
      ['live', 100],
    ]);
    expect((await topProducts(ctx, period)).map((r) => [r.code, r.revenue])).toEqual([
      ['LIVE', 100],
    ]);
    expect((await rankCustomers(ctx)).map((r) => [r.contactId, r.revenue, r.topProduct])).toEqual([
      ['contact-live', 100, 'Live procedure'],
    ]);
    const detail = await contactFinanceSummary(ctx, 'contact-void');
    expect(detail).toMatchObject({
      revenue: 0,
      invoices: 0,
      purchased: false,
      reservedOnly: false,
      loyal: false,
    });
    expect(detail?.recentInvoices).toHaveLength(1); // History retains the void record.
    const classification = new PgDialect().sqlToQuery(
      sql`with ${CONTACT_PARTY}, ${contactInvoiceClassSql({ keywords: ['reserva'], label: 'Deposit' })} select contact_id, total from contact_invoice_class`,
    );
    const rows = await db.query(classification.sql, classification.params);
    expect(rows.rows).toEqual([{ contact_id: 'contact-live', total: 100 }]);
  });

  it('keeps the absolute loss visible with nonpositive billed revenue and a defined zero margin rate', async () => {
    await invoice('refund', 'paid', -100);
    await cost(20);
    const result = await financeSummary(ctx, period, 'business');
    expect(result).toMatchObject({ netRevenue: -120, marginRate: 0 });
  });

  it('reports all-void and empty populations without division by zero', async () => {
    const empty = await financeSummary(ctx, period, 'personal');
    expect(empty).toMatchObject({ invoiceCount: 0, voidRate: 0, marginRate: 0, avgTicket: 0 });
    await invoice('void-only', 'void', 100);
    configureCache({ backend: new MemoryBackend(), namespace: 'finance-summary-all-void' });
    const allVoid = await financeSummary(ctx, period, 'personal');
    expect(allVoid).toMatchObject({
      invoiceCount: 0,
      voidCount: 1,
      voidRate: 1,
      uniqueClients: 0,
      newClients: 0,
    });
  });
});
