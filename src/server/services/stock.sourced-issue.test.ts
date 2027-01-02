import '$server/test-utils/stock-work-unit-boundary';
import { emptyStockCostProjectionSql } from '$server/test-utils/stock-cost-empty-projection';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { SQL, is } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { stkEntries } from '$server/db/pg-schema/stock';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';

const boundaries = vi.hoisted(() => ({ audit: vi.fn(), afterTransaction: vi.fn(), role: 'owner' }));
vi.mock('$server/db/pg-client', () => ({
  getOrgTransactionDb: (db: {
    transaction: (callback: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
  }) => ({
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      const result = await db.transaction(callback);
      await boundaries.afterTransaction();
      return result;
    },
  }),
}));
vi.mock('./activity.service', () => ({ recordAudit: boundaries.audit }));
vi.mock('./notif.service', () => ({ registerNotifCandidateSource: vi.fn() }));
// Sequence formatting is unrelated; actual ledger, bins, entry transactions and
// PostgreSQL row locks/constraints execute. Multi-connection races remain 10-03.
vi.mock('./naming-series', () => ({ nextSerialId: async () => 'STE-FIXTURE' }));
vi.mock('./rbac.service', async (load) => ({
  ...(await load<typeof import('./rbac.service')>()),
  resolveFreshOperatorCapabilitiesForWriteInTransaction: async () => ({
    roleModel: 'legacy',
    membershipRole: 'member',
    roles: [boundaries.role],
    realRoles: [boundaries.role],
  }),
}));
import {
  findEntryByInvoice,
  cancelEntry,
  createIssueFromInvoice,
  createServiceIssue,
  lockStockWrite,
  submitEntry,
  updateEntry,
  deleteEntry,
} from './stock.service';
import {
  planBookingReservationInTx,
  realizeAccruals,
  replaceOpenBookingReservationInTx,
} from './stock-accruals.service';
import { withOrgCore } from '$server/db/with-org-core';
import { registerHistoricalStockCount } from './stock-count-backfill';
import {
  invoiceCollisionSql,
  invoiceInvalidIdentitySql,
  validatePreflightArgs,
} from '../../../scripts/stock-invoice-dedupe-preflight';

const client = new PGlite();
const queries: string[] = [];
const db = drizzle(client, {
  logger: {
    logQuery: (query) => {
      queries.push(query);
    },
  },
});
const ORG = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const INVOICE = '20000000-0000-4000-8000-abcdef000001';
const ITEM = '30000000-0000-4000-8000-000000000001';
const WH = '40000000-0000-4000-8000-000000000001';
const BOOKING = '60000000-0000-4000-8000-000000000001';
const PRODUCT = '60000000-0000-4000-8000-000000000002';
const ITEM_OPEN = '60000000-0000-4000-8000-000000000003';
const PROFILE = '60000000-0000-4000-8000-000000000004';
const TARGET = '60000000-0000-4000-8000-000000000005';
const ctx: CoreCtx = { tenantId: ORG, db: db as unknown as CoreCtx['db'] };
const actor = { id: null, name: null };
const input = {
  invoiceId: INVOICE,
  warehouseId: WH,
  lines: [{ itemId: ITEM, qty: 2 }],
  submit: true,
  actor,
};
const migration = readFileSync(
  new URL(
    '../../../supabase/migrations/20260909090200_stock_invoice_issue_identity.sql',
    import.meta.url,
  ),
  'utf8',
);

async function counts() {
  return (
    await client.query<{ entries: number; ledger: number; qty: string }>(`SELECT
    (SELECT count(*)::integer FROM stk_entries) AS entries,
    (SELECT count(*)::integer FROM stk_ledger) AS ledger,
    (SELECT qty::text FROM stk_bins WHERE org_id='${ORG}') AS qty`)
  ).rows[0];
}
async function addEntry(org: string, status: string, metadata: unknown) {
  return client.query(
    "INSERT INTO stk_entries (org_id,type,status,metadata) VALUES ($1,'issue',$2,$3) RETURNING id",
    [org, status, JSON.stringify(metadata)],
  );
}

beforeAll(async () => {
  await client.exec(`CREATE ROLE app_ledger; CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE fin_invoices (id uuid PRIMARY KEY, org_id text NOT NULL, provider_ref text);
    CREATE TABLE fin_products (id uuid PRIMARY KEY, org_id text NOT NULL, name text NOT NULL);
    CREATE TABLE sched_bookings (id uuid PRIMARY KEY, org_id text NOT NULL, start_time timestamptz NOT NULL, product_id uuid, metadata jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'completed');
    CREATE TABLE pos_ticket_lines (id uuid PRIMARY KEY, org_id text NOT NULL, booking_id uuid,
      ticket_id uuid, kind text, fin_product_id uuid, plan_id uuid);
    CREATE TABLE pos_tickets (id uuid PRIMARY KEY, org_id text NOT NULL, status text NOT NULL,
      stock_entry_id uuid, stock_warning jsonb);
    CREATE TABLE stk_items (id uuid PRIMARY KEY, org_id text NOT NULL, units_per_stock_uom numeric, uom text, consumption_uom text, is_stock_item boolean default true,
      code text NOT NULL DEFAULT 'FIXTURE-ITEM', name text NOT NULL DEFAULT 'Fixture Item');
    CREATE TABLE stk_warehouses (id uuid PRIMARY KEY, org_id text NOT NULL, archived_at timestamptz,
      created_at timestamptz not null default now(), name text not null default 'Almacén Principal');
    CREATE TABLE stk_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL,
      human_id text, type text NOT NULL, status text NOT NULL DEFAULT 'draft', party_id uuid,
      note text, posted_at timestamptz, created_by text, metadata jsonb NOT NULL DEFAULT '{}',
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(org_id,id));
    CREATE TABLE stk_entry_lines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL,
      entry_id uuid NOT NULL REFERENCES stk_entries, item_id uuid NOT NULL, qty numeric NOT NULL, uom text,
      rate numeric, from_warehouse_id uuid, to_warehouse_id uuid, line_no integer NOT NULL DEFAULT 0);
    CREATE TABLE stk_ledger (id bigserial PRIMARY KEY, org_id text NOT NULL, item_id uuid NOT NULL,
      warehouse_id uuid NOT NULL, entry_id uuid NOT NULL, qty_delta numeric NOT NULL, qty_after numeric NOT NULL,
      valuation_rate numeric NOT NULL, value_delta numeric NOT NULL, posted_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE stk_bins (org_id text NOT NULL, item_id uuid NOT NULL, warehouse_id uuid NOT NULL,
      qty numeric NOT NULL, valuation_rate numeric NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (org_id,item_id,warehouse_id));
    CREATE TABLE stk_consumption (org_id text NOT NULL, fin_product_id uuid NOT NULL,
      item_id uuid NOT NULL, qty_per_unit numeric NOT NULL);
    CREATE TABLE stk_item_components (org_id text NOT NULL, parent_item_id uuid NOT NULL,
      child_item_id uuid NOT NULL, qty numeric NOT NULL, optional boolean not null default false,
      default_included boolean not null default true, choice_group text);
    ${emptyStockCostProjectionSql}
    GRANT USAGE ON SCHEMA public TO app_ledger;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_ledger;
    REVOKE UPDATE, DELETE ON stk_ledger FROM app_ledger;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO app_ledger;`);
  for (const table of [
    'fin_invoices',
    'stk_items',
    'stk_warehouses',
    'stk_entries',
    'stk_entry_lines',
    'stk_ledger',
    'stk_bins',
  ]) {
    await client.exec(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY fixture_org ON ${table} TO app_ledger USING (org_id = current_setting('app.current_org_id',true))
      WITH CHECK (org_id = current_setting('app.current_org_id',true));`);
  }
  await client.exec(migration);
  for (const filename of [
    '20260705230000_stock_accruals.sql',
    '20261206153000_stock_checkpoints.sql',
  ]) {
    await client.exec(
      readFileSync(new URL(`../../../supabase/migrations/${filename}`, import.meta.url), 'utf8'),
    );
  }
  await client.exec('ALTER TABLE stk_accruals ADD COLUMN ledger_position bigint');
}, 30_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  queries.length = 0;
  boundaries.audit.mockReset();
  boundaries.afterTransaction.mockReset();
  boundaries.role = 'owner';
  await client.exec(
    'TRUNCATE stk_ledger, stk_bins, stk_entry_lines, stk_entries, fin_invoices, stk_items, stk_warehouses, fin_products, sched_bookings, pos_ticket_lines, stk_consumption, stk_item_components CASCADE',
  );
  await client.query('INSERT INTO fin_invoices VALUES ($1,$2,$3)', [
    INVOICE,
    ORG,
    'synthetic-invoice',
  ]);
  await client.query('INSERT INTO stk_items (id,org_id,units_per_stock_uom) VALUES ($1,$2,10)', [
    ITEM,
    ORG,
  ]);
  await client.query('INSERT INTO stk_warehouses (id, org_id) VALUES ($1,$2)', [WH, ORG]);
  await client.query(
    'INSERT INTO stk_bins (org_id,item_id,warehouse_id,qty,valuation_rate) VALUES ($1,$2,$3,10,5)',
    [ORG, ITEM, WH],
  );
});
afterEach(() => vi.unstubAllEnvs());

describe('appointment stock checkpoint posting on embedded PostgreSQL', () => {
  const at = '2026-11-18T21:00:00Z';
  async function fixture({ mixed = false, start = at }: { mixed?: boolean; start?: string } = {}) {
    await client.query('insert into sched_bookings values ($1,$2,$3,$4)', [
      BOOKING,
      ORG,
      start,
      PRODUCT,
    ]);
    await client.query("insert into fin_products values ($1,$2,'Synthetic treatment')", [
      PRODUCT,
      ORG,
    ]);
    await client.exec(`select set_config('app.current_profile_id', '${PROFILE}', false);
      insert into stk_counts (id, org_id, human_id, warehouse_id, counted_at, created_by)
      values ('${INVOICE}', '${ORG}', 'CNT-FIXTURE', '${WH}', '${at}', '${PROFILE}');
      insert into stk_count_lines (org_id,count_id,item_id,warehouse_id,counted_qty,system_qty)
      values ('${ORG}','${INVOICE}','${ITEM}','${WH}',10,10);
      update stk_counts set status='locked', locked_at=now(), locked_by='${PROFILE}' where id='${INVOICE}';
    `);
    if (mixed) {
      await client.query('insert into stk_items (id,org_id) values ($1,$2)', [ITEM_OPEN, ORG]);
      await client.query(
        'insert into stk_bins (org_id,item_id,warehouse_id,qty,valuation_rate) values ($1,$2,$3,10,5)',
        [ORG, ITEM_OPEN, WH],
      );
    }
    for (const id of mixed ? [ITEM, ITEM_OPEN] : [ITEM]) {
      await client.query(
        `insert into stk_accruals (org_id,source,source_id,fin_product_id,item_id,warehouse_id,qty_consumption,qty)
        values ($1,'booking',$2,$3,$4,$5,2,2)`,
        [ORG, BOOKING, PRODUCT, id, WH],
      );
    }
  }
  const realize = () => realizeAccruals(ctx, { source: 'booking', sourceId: BOOKING, actor });
  /** What a short completion left before partial deduction: the full issue, still a draft. */
  const olderDraft = () =>
    createServiceIssue(ctx, {
      finProductId: PRODUCT,
      quantity: 1,
      warehouseId: WH,
      lines: [ITEM, ITEM_OPEN].map((itemId) => ({ itemId, qty: 0, qtyConsumption: 2 })),
      actor,
      source: 'booking',
      sourceId: BOOKING,
    });

  it.each([true, false])(
    'replaces the open set, including an empty target recipe (%s mapped)',
    async (mapped) => {
      await fixture();
      await client.query('insert into stk_items (id,org_id) values ($1,$2)', [ITEM_OPEN, ORG]);
      if (mapped)
        await client.query('insert into stk_consumption values ($1,$2,$3,3)', [
          ORG,
          TARGET,
          ITEM_OPEN,
        ]);
      const replace = () =>
        withOrgCore(ctx, async (tx) => {
          const guard = await lockStockWrite(tx, ctx);
          const rows = await planBookingReservationInTx(tx, ctx, {
            bookingId: BOOKING,
            productId: TARGET,
          });
          await replaceOpenBookingReservationInTx(tx, ctx, guard, BOOKING, rows);
        });
      await replace();
      await replace();
      expect(
        (await client.query('select fin_product_id, item_id, qty::text from stk_accruals')).rows,
      ).toEqual(mapped ? [{ fin_product_id: TARGET, item_id: ITEM_OPEN, qty: '3' }] : []);
      expect((await client.query('select 1 from stk_ledger')).rows).toEqual([]);
    },
  );

  it('does not choose a configurable ingredient or overwrite settled accruals', async () => {
    await fixture();
    await client.query('insert into stk_items (id,org_id) values ($1,$2)', [ITEM_OPEN, ORG]);
    await client.query('insert into stk_consumption values ($1,$2,$3,3)', [ORG, TARGET, ITEM_OPEN]);
    await client.query('insert into stk_item_components values ($1,$2,$3,1,false,true,$4)', [
      ORG,
      ITEM_OPEN,
      ITEM,
      'variant',
    ]);
    const replace = () =>
      withOrgCore(ctx, async (tx) => {
        const guard = await lockStockWrite(tx, ctx);
        const rows = await planBookingReservationInTx(tx, ctx, {
          bookingId: BOOKING,
          productId: TARGET,
        });
        await replaceOpenBookingReservationInTx(tx, ctx, guard, BOOKING, rows);
      });
    await expect(replace()).rejects.toMatchObject({ code: 'choice_required' });
    await client.exec('delete from stk_item_components');
    await realize();
    await expect(replace()).rejects.toMatchObject({ code: 'manual_review' });
    expect(
      (await client.query('select fin_product_id, item_id, status from stk_accruals')).rows,
    ).toEqual([{ fin_product_id: PRODUCT, item_id: ITEM, status: 'realized' }]);
  });

  it('releases exactly the realized accrual owned by a cancelled booking movement', async () => {
    await fixture();
    const posted = await realize();
    if (!posted.entry) throw new Error('expected an issued booking movement');
    const unrelated = randomUUID();
    await client.query(
      `insert into stk_accruals (org_id,source,source_id,fin_product_id,item_id,warehouse_id,
        qty_consumption,qty,status,realized_entry_id) values ($1,'booking',$2,$3,$4,$5,2,2,'realized',$6)`,
      [ORG, unrelated, PRODUCT, ITEM, WH, posted.entry.id],
    );

    await cancelEntry(ctx, posted.entry.id, actor);

    const accrual = (id: string) =>
      client.query(
        'select status, realized_entry_id, released_at is not null as released from stk_accruals where source_id = $1',
        [id],
      );
    expect((await accrual(BOOKING)).rows).toEqual([
      { status: 'released', realized_entry_id: posted.entry.id, released: true },
    ]);
    expect((await accrual(unrelated)).rows).toEqual([
      { status: 'realized', realized_entry_id: posted.entry.id, released: false },
    ]);
    expect((await counts()).qty).toBe('10');
  });

  it('rolls back the movement cancellation when the booking accrual cannot be released', async () => {
    await fixture();
    const posted = await realize();
    if (!posted.entry) throw new Error('expected an issued booking movement');
    const before = await counts();
    await client.exec(`create function fixture_refuse_release() returns trigger language plpgsql as $$
      begin raise exception 'fixture refuses release'; end; $$;
      create trigger fixture_refuse_release before update on stk_accruals for each row
      when (old.status = 'realized' and new.status = 'released') execute function fixture_refuse_release();`);
    try {
      await expect(cancelEntry(ctx, posted.entry.id, actor)).rejects.toThrow();
      expect(await counts()).toEqual(before);
      expect((await client.query('select status from stk_entries')).rows).toEqual([
        { status: 'submitted' },
      ]);
      expect((await client.query('select status from stk_accruals')).rows).toEqual([
        { status: 'realized' },
      ]);
    } finally {
      await client.exec(
        'drop trigger fixture_refuse_release on stk_accruals; drop function fixture_refuse_release()',
      );
    }
  });

  it('at the exact cutoff issues only the uncounted item, releases the covered one, and retries once', async () => {
    vi.stubEnv('HUB_STOCK_CHECKPOINT_135_ORG_IDS', ORG);
    await fixture({ mixed: true });
    const first = await realize();
    expect(first).toMatchObject({
      entry: { status: 'submitted', physicalAt: new Date(at) },
      realized: 1,
      stockWarning: null,
    });
    expect((await realize()).entry?.id).toBe(first.entry?.id);
    expect((await client.query('select item_id, qty_delta::text from stk_ledger')).rows).toEqual([
      { item_id: ITEM_OPEN, qty_delta: '-2' },
    ]);
    expect(
      (await client.query('select item_id, status from stk_accruals order by item_id')).rows,
    ).toEqual([
      { item_id: ITEM, status: 'released' },
      { item_id: ITEM_OPEN, status: 'realized' },
    ]);
    expect(
      (await client.query('select item_id, qty_delta::text from stk_checkpoint_skips')).rows,
    ).toEqual([{ item_id: ITEM, qty_delta: '-0.2' }]);
  });

  it('posts a zero-ledger movement and can cancel it after the flag is unset', async () => {
    vi.stubEnv('HUB_STOCK_CHECKPOINT_135_ORG_IDS', ORG);
    await fixture();
    const posted = await realize();
    if (!posted.entry) throw new Error('expected an auditable movement');
    expect(await counts()).toEqual({ entries: 1, ledger: 0, qty: '10' });
    vi.stubEnv('HUB_STOCK_CHECKPOINT_135_ORG_IDS', '');
    expect((await cancelEntry(ctx, posted.entry.id, actor)).status).toBe('cancelled');
    expect(await counts()).toEqual({ entries: 1, ledger: 0, qty: '10' });
    expect((await client.query('select phase from stk_checkpoint_skips')).rows).toEqual([
      { phase: 'submit' },
    ]);
  });

  it('leaves stock behavior unchanged when only another organization is enabled', async () => {
    vi.stubEnv('HUB_STOCK_CHECKPOINT_135_ORG_IDS', `${OTHER}, *`);
    await fixture();
    expect(await realize()).toMatchObject({
      entry: { status: 'submitted', physicalAt: null },
      realized: 1,
    });
    expect((await counts()).ledger).toBe(1);
    expect((await client.query('select phase from stk_checkpoint_skips')).rows).toEqual([]);
  });

  it('physically later bookings still deduct, even when a checkpoint exists', async () => {
    vi.stubEnv('HUB_STOCK_CHECKPOINT_135_ORG_IDS', ORG);
    await fixture({ start: '2026-11-18T21:00:01Z' });
    expect(await realize()).toMatchObject({ entry: { status: 'submitted' }, realized: 1 });
    expect((await counts()).ledger).toBe(1);
  });

  it('manually posts a frozen booking draft without bypassing the count or keeping its reservations', async () => {
    vi.stubEnv('HUB_STOCK_CHECKPOINT_135_ORG_IDS', ORG);
    await fixture({ mixed: true });
    await client.query('update stk_bins set qty=0 where item_id=$1', [ITEM_OPEN]);
    await olderDraft();
    const failed = await realize();
    expect(failed.stockWarning?.code).toBe('negative_stock');
    if (!failed.entry) throw new Error('expected the draft to be retained');
    await client.query('update stk_bins set qty=10 where item_id=$1', [ITEM_OPEN]);
    await submitEntry(ctx, failed.entry.id, actor);
    expect((await client.query('select status from stk_accruals order by item_id')).rows).toEqual([
      { status: 'released' },
      { status: 'realized' },
    ]);
    expect((await client.query('select phase from stk_checkpoint_skips')).rows).toEqual([
      { phase: 'submit' },
    ]);
  });

  it('cancels an old sale issue without returning the covered item or its value residual', async () => {
    vi.stubEnv('HUB_STOCK_CHECKPOINT_135_ORG_IDS', ORG);
    await fixture({ mixed: true });
    const oldIssue = randomUUID();
    await client.exec(`insert into stk_entries(id,org_id,type,status,posted_at,metadata)
      values ('${oldIssue}','${ORG}','issue','submitted','2026-10-01T12:00Z','{"source":"pos"}');
      insert into stk_ledger (org_id,item_id,warehouse_id,entry_id,qty_delta,qty_after,valuation_rate,value_delta)
      values ('${ORG}','${ITEM}','${WH}','${oldIssue}',-4,10,5,-20),
             ('${ORG}','${ITEM}','${WH}','${oldIssue}',0,10,5,0.05),
             ('${ORG}','${ITEM_OPEN}','${WH}','${oldIssue}',-2,10,5,-10);`);
    await cancelEntry(ctx, oldIssue, actor);
    expect(
      (await client.query('select item_id, qty::text from stk_bins order by item_id')).rows,
    ).toEqual([
      { item_id: ITEM, qty: '10' },
      { item_id: ITEM_OPEN, qty: '12' },
    ]);
    expect(
      (await client.query('select item_id, qty_delta::text, phase from stk_checkpoint_skips')).rows,
    ).toEqual([{ item_id: ITEM, qty_delta: '4', phase: 'cancel' }]);
    expect((await client.query('select count(*)::int as n from stk_ledger')).rows).toEqual([
      { n: 4 },
    ]);
  });

  it('preserves a live sale-issued mark on both booking completion and manual draft retry', async () => {
    vi.stubEnv('HUB_STOCK_CHECKPOINT_135_ORG_IDS', ORG);
    await fixture({ mixed: true });
    await client.query('update stk_bins set qty=0 where item_id=$1', [ITEM_OPEN]);
    await olderDraft();
    const failed = await realize();
    expect(failed.stockWarning?.code).toBe('negative_stock');
    if (!failed.entry) throw new Error('expected the pre-sale stock draft');

    const lineId = randomUUID();
    await client.query('insert into pos_ticket_lines values ($1,$2,$3)', [lineId, ORG, BOOKING]);
    await client.query('update sched_bookings set metadata = $2 where id=$1', [
      BOOKING,
      {
        issuedAtSale: { ticketId: randomUUID(), lineId, humanId: 'POS-FIXTURE', at },
      },
    ]);
    await client.query('update stk_bins set qty=10 where item_id=$1', [ITEM_OPEN]);

    await expect(submitEntry(ctx, failed.entry.id, actor)).rejects.toMatchObject({
      code: 'booking_stock_issued_at_sale',
    });
    expect(await realize()).toMatchObject({
      entry: null,
      realized: 0,
      issuedAtSale: { humanId: 'POS-FIXTURE' },
    });
    expect((await client.query('select status from stk_accruals order by item_id')).rows).toEqual([
      { status: 'released' },
      { status: 'released' },
    ]);
    expect((await client.query('select id from stk_ledger')).rows).toEqual([]);
    expect((await client.query('select id from stk_checkpoint_skips')).rows).toEqual([]);
  });
});

it('adopts six historical count lines without writing balances and makes the second apply a no-op', async () => {
  const earlier = randomUUID();
  const adjustment = randomUUID();
  await client.exec(`insert into stk_entries (id,org_id,human_id,type,status,posted_at,metadata)
    values ('${earlier}','${ORG}','STE-2026-00690','receipt','submitted','2026-11-18T19:00Z','{}'),
           ('${adjustment}','${ORG}','STE-2026-00694','adjustment','submitted','2026-11-19T00:00Z',
           '{"countedAt":"2026-11-18T16:00:00-05:00","reconciliation":true}');`);
  const items = [
    ['Toxina Botulinica Dysport', 1500],
    ['Toxina Botulinica INIBO', 641],
    ['HA Saypha Filler', 33],
    ['HA Saypha Volume Plus', 78],
    ['HA Saypha Volume', 31],
    ['Ácido Desoxicolico', 302],
  ] as const;
  for (const [i, [name, qty]] of items.entries()) {
    const itemId = randomUUID();
    await client.query('insert into stk_items(id,org_id,name) values ($1,$2,$3)', [
      itemId,
      ORG,
      name,
    ]);
    await client.query(
      `insert into stk_bins (org_id,item_id,warehouse_id,qty,valuation_rate)
      values ($1,$2,$3,$4,1)`,
      [ORG, itemId, WH, qty],
    );
    await client.query(
      `insert into stk_ledger (org_id,item_id,warehouse_id,entry_id,qty_delta,qty_after,valuation_rate,value_delta)
      values ($1,$2,$3,$4,$5,$5,1,$5)`,
      [ORG, itemId, WH, earlier, i ? qty : qty + 4],
    );
    if (!i)
      await client.query(
        `insert into stk_ledger (org_id,item_id,warehouse_id,entry_id,qty_delta,qty_after,valuation_rate,value_delta)
      values ($1,$2,$3,$4,-4,$5,1,-4)`,
        [ORG, itemId, WH, adjustment, qty],
      );
  }
  const ownerCtx = { ...ctx, profileId: PROFILE };
  boundaries.role = 'staff';
  await expect(registerHistoricalStockCount(ownerCtx, adjustment, true)).rejects.toThrow(
    'organization owner',
  );
  boundaries.role = 'owner';
  expect((await registerHistoricalStockCount(ownerCtx, adjustment, true)).state).toBe('registered');
  expect((await registerHistoricalStockCount(ownerCtx, adjustment, true)).state).toBe(
    'already_registered',
  );
  expect((await client.query(`select count(*)::int as n from stk_count_lines`)).rows).toEqual([
    { n: 6 },
  ]);
  expect((await client.query(`select count(*)::int as n from stk_ledger`)).rows).toEqual([
    { n: 7 },
  ]);
  await expect(cancelEntry(ctx, adjustment, actor)).rejects.toMatchObject({
    code: 'count_adjustment',
  });
});

describe('invoice issue retry behavior on embedded PostgreSQL', () => {
  it('returns the established submitted result after response loss without another effect', async () => {
    boundaries.audit.mockRejectedValueOnce(new Error('synthetic post-commit response loss'));
    await expect(createIssueFromInvoice(ctx, input)).rejects.toThrow('response loss');
    const entry = await createIssueFromInvoice(ctx, input);
    expect(entry.status).toBe('submitted');
    expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '8' });
    expect(boundaries.audit).toHaveBeenCalledTimes(1);
  });
  it('resumes the same draft after the creation/submission boundary', async () => {
    const draft = await createIssueFromInvoice(ctx, { ...input, submit: false });
    const submitted = await createIssueFromInvoice(ctx, input);
    expect(submitted.id).toBe(draft.id);
    expect(submitted.status).toBe('submitted');
    expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '8' });
  });
  it('retains insufficient-stock handling and recovers the same draft after replenishment', async () => {
    const request = { ...input, lines: [{ itemId: ITEM, qty: 12 }] };
    await expect(createIssueFromInvoice(ctx, request)).rejects.toMatchObject({
      code: 'negative_stock',
    });
    expect(await counts()).toEqual({ entries: 1, ledger: 0, qty: '10' });
    // Synthetic fixture replenishment; production correction must use normal receipts.
    await client.exec('UPDATE stk_bins SET qty=20');
    await createIssueFromInvoice(ctx, request);
    expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '8' });
  });
  it('rejects an intervening draft edit before its locked submission', async () => {
    boundaries.afterTransaction.mockImplementationOnce(async () => {
      await client.exec('UPDATE stk_entry_lines SET qty=4');
    });
    await expect(createIssueFromInvoice(ctx, input)).rejects.toMatchObject({
      code: 'duplicate_invoice',
    });
    expect(await counts()).toEqual({ entries: 1, ledger: 0, qty: '10' });
  });
  it('rejects an intervening entry type change before submission', async () => {
    boundaries.afterTransaction.mockImplementationOnce(async () => {
      await client.exec("UPDATE stk_entries SET type='adjustment'");
    });
    await expect(createIssueFromInvoice(ctx, input)).rejects.toMatchObject({
      code: 'duplicate_invoice',
    });
    expect(await counts()).toEqual({ entries: 1, ledger: 0, qty: '10' });
  });
  it('rolls back a mid-submission database failure and retries the same draft', async () => {
    await client.exec(`CREATE FUNCTION fixture_fail_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic ledger interruption'; END $$;
      CREATE TRIGGER fixture_fail BEFORE INSERT ON stk_ledger FOR EACH ROW EXECUTE FUNCTION fixture_fail_ledger();`);
    try {
      await expect(createIssueFromInvoice(ctx, input)).rejects.toThrow();
      expect(await counts()).toEqual({ entries: 1, ledger: 0, qty: '10' });
    } finally {
      await client.exec(
        'DROP TRIGGER fixture_fail ON stk_ledger; DROP FUNCTION fixture_fail_ledger()',
      );
    }
    const before = (await client.query<{ id: string }>('SELECT id FROM stk_entries')).rows[0];
    const result = await createIssueFromInvoice(ctx, input);
    expect(result.id).toBe(before.id);
    expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '8' });
  });
  it('rejects changed payload without changing the established draft', async () => {
    const original = await createIssueFromInvoice(ctx, { ...input, submit: false });
    await expect(
      createIssueFromInvoice(ctx, { ...input, lines: [{ itemId: ITEM, qty: 3 }] }),
    ).rejects.toMatchObject({ code: 'duplicate_invoice' });
    expect((await client.query('SELECT id,status FROM stk_entries')).rows).toEqual([
      { id: original.id, status: 'draft' },
    ]);
    expect((await counts()).ledger).toBe(0);
  });
  it('converts product-specific consumption quantities once per accepted issue', async () => {
    const request = { ...input, lines: [{ itemId: ITEM, qty: 999, qtyConsumption: 5 }] };
    const first = await createIssueFromInvoice(ctx, request);
    const again = await createIssueFromInvoice(ctx, request);
    expect(first.id).toBe(again.id);
    expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '9.5' });
  });
  it('preserves cancelled history and permits one explicit replacement', async () => {
    const first = await createIssueFromInvoice(ctx, input);
    await cancelEntry(ctx, first.id, actor);
    const originalRows = (await client.query('SELECT * FROM stk_ledger ORDER BY id')).rows;
    const replacement = await createIssueFromInvoice(ctx, input);
    expect(replacement.id).not.toBe(first.id);
    expect((await client.query('SELECT * FROM stk_ledger ORDER BY id LIMIT 2')).rows).toEqual(
      originalRows,
    );
    expect(await counts()).toEqual({ entries: 2, ledger: 3, qty: '8' });
  });
  it('converges overlapping requests, while the generic submit API still rejects double-submit', async () => {
    const [a, b] = await Promise.all([
      createIssueFromInvoice(ctx, input),
      createIssueFromInvoice(ctx, input),
    ]);
    expect(a.id).toBe(b.id);
    expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '8' });
    await expect(submitEntry(ctx, a.id, actor)).rejects.toMatchObject({ code: 'not_draft' });
  });
  it('locks draft guards and rejects edits/deletion after submission without altering history', async () => {
    const draft = await createIssueFromInvoice(ctx, { ...input, submit: false });
    queries.length = 0;
    await updateEntry(ctx, draft.id, { note: 'synthetic note' });
    expect(
      queries.some(
        (query) =>
          query.startsWith('select') &&
          query.includes('"stk_entries"') &&
          query.endsWith('for update'),
      ),
    ).toBe(true);
    await createIssueFromInvoice(ctx, input);
    const ledger = (await client.query('SELECT * FROM stk_ledger ORDER BY id')).rows;
    await expect(updateEntry(ctx, draft.id, { lines: [] })).rejects.toMatchObject({
      code: 'not_draft',
    });
    queries.length = 0;
    await expect(deleteEntry(ctx, draft.id)).rejects.toMatchObject({ code: 'not_draft' });
    expect(
      queries.some(
        (query) =>
          query.startsWith('select') &&
          query.includes('"stk_entries"') &&
          query.endsWith('for update'),
      ),
    ).toBe(true);
    expect((await client.query('SELECT * FROM stk_ledger ORDER BY id')).rows).toEqual(ledger);
    expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '8' });
    expect(await updateEntry({ ...ctx, tenantId: OTHER }, draft.id, { note: 'denied' })).toBeNull();
    expect(await deleteEntry({ ...ctx, tenantId: OTHER }, draft.id)).toBe(false);
  });
  it('still permits deleting an unsubmitted draft', async () => {
    const draft = await createIssueFromInvoice(ctx, { ...input, submit: false });
    expect(await deleteEntry(ctx, draft.id)).toBe(true);
    expect(await counts()).toEqual({ entries: 0, ledger: 0, qty: '10' });
  });
  it('rejects a different tenant before any issue is created', async () => {
    await expect(createIssueFromInvoice({ ...ctx, tenantId: OTHER }, input)).rejects.toMatchObject({
      code: 'invoice_not_found',
    });
    expect((await counts()).entries).toBe(0);
  });
  it('finds legacy case/space IDs without rewriting their metadata', async () => {
    const draft = await createIssueFromInvoice(ctx, { ...input, submit: false });
    const legacy = { invoiceId: ` ${INVOICE.toUpperCase()} ` };
    await client.query('UPDATE stk_entries SET metadata=$1 WHERE id=$2', [
      JSON.stringify(legacy),
      draft.id,
    ]);
    expect((await findEntryByInvoice(ctx, INVOICE))?.id).toBe(draft.id);
    expect((await createIssueFromInvoice(ctx, input)).id).toBe(draft.id);
    expect(
      (await client.query('SELECT metadata FROM stk_entries WHERE id=$1', [draft.id])).rows,
    ).toEqual([{ metadata: legacy }]);
  });
  it.each([`{${INVOICE}}`, INVOICE.replaceAll('-', '')])(
    'uses locked canonical invoice identity for %s',
    async (invoiceId) => {
      const first = await createIssueFromInvoice(ctx, { ...input, invoiceId });
      const again = await createIssueFromInvoice(ctx, input);
      expect(first.id).toBe(again.id);
      expect(first.status).toBe('submitted');
      expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '8' });
    },
  );
  it.each(['item', 'warehouse'])(
    'rejects alternate/malformed %s IDs before any draft or ledger mutation',
    async (field) => {
      const original = field === 'item' ? ITEM : WH;
      for (const value of [`{${original}}`, original.replaceAll('-', ''), 'invalid-id']) {
        const request =
          field === 'item'
            ? { ...input, lines: [{ itemId: value, qty: 999, qtyConsumption: 5 }] }
            : { ...input, warehouseId: value };
        await expect(createIssueFromInvoice(ctx, request)).rejects.toMatchObject({
          code: 'invalid_line',
        });
        expect(await counts()).toEqual({ entries: 0, ledger: 0, qty: '10' });
        expect((await client.query('SELECT * FROM stk_entry_lines')).rows).toEqual([]);
      }
    },
  );
  it('normalizes uppercase/space IDs before authoritative consumption conversion and retry', async () => {
    // Include hex letters so case normalization is actually exercised.
    const item = '30000000-0000-4000-8000-abcdef000001';
    const warehouse = '40000000-0000-4000-8000-abcdef000001';
    await client.query('UPDATE stk_items SET id=$1', [item]);
    await client.query('UPDATE stk_warehouses SET id=$1', [warehouse]);
    await client.query('UPDATE stk_bins SET item_id=$1,warehouse_id=$2', [item, warehouse]);
    const first = await createIssueFromInvoice(ctx, {
      ...input,
      warehouseId: ` ${warehouse.toUpperCase()} `,
      lines: [{ itemId: ` ${item.toUpperCase()} `, qty: 999, qtyConsumption: 5 }],
    });
    const again = await createIssueFromInvoice(ctx, {
      ...input,
      warehouseId: warehouse,
      lines: [{ itemId: item, qty: 999, qtyConsumption: 5 }],
    });
    expect(first.id).toBe(again.id);
    expect(await counts()).toEqual({ entries: 1, ledger: 1, qty: '9.5' });
  });
  it('uses canonical invoice UUID identity for case variants', async () => {
    const first = await createIssueFromInvoice(ctx, { ...input, invoiceId: INVOICE.toUpperCase() });
    const again = await createIssueFromInvoice(ctx, input);
    expect(first.id).toBe(again.id);
  });
});

describe('additive identity migration and preflight', () => {
  it('the Drizzle index independently enforces the same identity boundary', async () => {
    const config = getTableConfig(stkEntries).indexes.find(
      (index) => index.config.name === 'stk_entries_org_active_invoice_issue_uniq',
    )?.config;
    if (!config?.where || !is(config.columns[1], SQL))
      throw new Error('Missing source expression index');
    expect(config.unique).toBe(true);
    const dialect = new PgDialect();
    const expression = dialect.sqlToQuery(config.columns[1]);
    const predicate = dialect.sqlToQuery(config.where);
    expect([...expression.params, ...predicate.params]).toEqual([]);
    await client.exec(`CREATE UNIQUE INDEX fixture_source_invoice ON stk_entries
      (org_id, (${expression.sql.replaceAll('"stk_entries".', '')})) WHERE ${predicate.sql};
      DROP INDEX stk_entries_org_active_invoice_issue_uniq;`);
    try {
      await addEntry(ORG, 'draft', { invoiceId: INVOICE });
      await expect(
        addEntry(ORG, 'submitted', { invoiceId: ` ${INVOICE.toUpperCase()} ` }),
      ).rejects.toThrow();
      await addEntry(OTHER, 'submitted', { invoiceId: INVOICE });
      await addEntry(ORG, 'cancelled', { invoiceId: INVOICE });
      await addEntry(ORG, 'draft', {});
      await addEntry(ORG, 'draft', {});
      expect((await client.query(invoiceCollisionSql)).rows).toEqual([]);
    } finally {
      await client.exec(
        'DROP INDEX fixture_source_invoice; TRUNCATE stk_entry_lines, stk_entries CASCADE',
      );
      await client.exec(migration);
    }
  });

  it('rejects active duplicates, including case/space variants, but accepts cross-org and cancelled histories', async () => {
    await addEntry(ORG, 'submitted', { invoiceId: INVOICE });
    await expect(
      addEntry(ORG, 'draft', { invoiceId: ` ${INVOICE.toUpperCase()} `, source: 'manual' }),
    ).rejects.toThrow();
    await addEntry(OTHER, 'draft', { invoiceId: INVOICE });
    await addEntry(ORG, 'cancelled', { invoiceId: INVOICE });
    await addEntry(ORG, 'draft', {});
    await addEntry(ORG, 'draft', {});
    expect((await client.query(invoiceCollisionSql)).rows).toEqual([]);
  });
  it('rolls back a colliding migration without changing historical rows', async () => {
    await client.exec('DROP INDEX stk_entries_org_active_invoice_issue_uniq');
    await addEntry(ORG, 'draft', { invoiceId: INVOICE });
    await addEntry(ORG, 'submitted', { invoiceId: INVOICE.toUpperCase() });
    const before = (await client.query('SELECT * FROM stk_entries ORDER BY id')).rows;
    expect((await client.query(invoiceCollisionSql)).rows).toHaveLength(1);
    await expect(client.exec(migration)).rejects.toThrow('Duplicate active invoice issues');
    await client.exec('ROLLBACK');
    expect((await client.query('SELECT * FROM stk_entries ORDER BY id')).rows).toEqual(before);
    // Reset only disposable fixture data so subsequent tests retain the invariant.
    await client.exec('TRUNCATE stk_entry_lines, stk_entries CASCADE');
    await client.exec(migration);
  });
  it.each([null, '', 42])(
    'reports invalid identity %s and aborts migration without a rewrite',
    async (identity) => {
      await client.exec('DROP INDEX stk_entries_org_active_invoice_issue_uniq');
      await addEntry(ORG, 'draft', { invoiceId: identity });
      expect((await client.query(invoiceInvalidIdentitySql)).rows).toHaveLength(1);
      await expect(client.exec(migration)).rejects.toThrow('Invalid active invoice issue identity');
      await client.exec('ROLLBACK');
      expect((await client.query('SELECT metadata FROM stk_entries')).rows).toEqual([
        { metadata: { invoiceId: identity } },
      ]);
      await client.exec('TRUNCATE stk_entry_lines, stk_entries CASCADE');
      await client.exec(migration);
    },
  );
  it('rejects unsafe or missing CLI mode without any database access', () => {
    expect(() => validatePreflightArgs(['--read-only'])).not.toThrow();
    for (const args of [[], ['--apply'], ['--read-only', '--apply']])
      expect(() => validatePreflightArgs(args)).toThrow();
  });
});
