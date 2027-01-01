import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** "Low stock" on real SQL (PGlite), through every place that decides it. */

const client = new PGlite();
const orm = drizzle(client);
// Production's postgres-js driver returns rows from `execute`; PGlite wraps them.
const tx = {
  select: orm.select.bind(orm),
  update: orm.update.bind(orm),
  execute: async (q: Parameters<typeof orm.execute>[0]) => (await orm.execute(q)).rows,
};
vi.mock('$server/db/with-org-core', async (original) => ({
  ...(await original<typeof import('$server/db/with-org-core')>()),
  withOrgCore: async (_scope: unknown, fn: (t: unknown) => unknown) => fn(tx),
}));
const h = vi.hoisted(() => ({ sources: new Map<string, (tx: unknown, org: string) => unknown>() }));
vi.mock('./notif.service', () => ({
  registerNotifCandidateSource: (key: string, source: never) => h.sources.set(key, source),
}));

import { stockLowRule } from './inbox/rules/stock-low';
import { defaultWarehouseInTx } from './stock-low';
import { listLowStock, updateWarehouse } from './stock.service';
import { stockServer } from '$server/modules/stock.server';

const ORG = 'org-low';
const ctx = { db: orm, tenantId: ORG } as never;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [MAIN, LOANS, ITEM] = [id(1), id(2), id(10)];

beforeAll(async () => {
  await client.exec(`
    create table stk_items (
      id uuid primary key, org_id text not null, code text not null, name text not null,
      uom text, item_group text, reorder_level numeric, archived_at timestamptz
    );
    create table stk_warehouses (
      id uuid primary key, org_id text not null, name text not null,
      parent_id uuid, is_default boolean not null default false, archived_at timestamptz,
      created_at timestamptz not null default now(), updated_at timestamptz
    );
    create unique index one_default on stk_warehouses (org_id) where is_default;
    create table stk_bins (
      org_id text not null, item_id uuid not null, warehouse_id uuid not null,
      qty numeric not null default 0, valuation_rate numeric not null default 0,
      primary key (org_id, item_id, warehouse_id)
    );
    create view stk_cost_bins_report_v1 as select * from stk_bins;
    create table app_notifications (
      org_id text, kind text not null, subject_id text, dedupe_key text, resolved_at timestamptz
    );
  `);
});
afterAll(() => client.close());
beforeEach(() =>
  client.exec(`
    truncate stk_items, stk_warehouses, stk_bins, app_notifications;
    insert into stk_warehouses (id, org_id, name, is_default, created_at) values
      ('${LOANS}', '${ORG}', 'Loans', false, '2026-01-01'),
      ('${MAIN}', '${ORG}', 'Main', true, '2026-02-01'),
      ('${id(3)}', 'org-other', 'Theirs', true, '2025-01-01');
    insert into stk_items (id, org_id, code, name, reorder_level) values
      ('${ITEM}', '${ORG}', 'SKU', 'Filler', 5),
      ('${id(11)}', '${ORG}', 'NO-LEVEL', 'No level', null),
      ('${id(12)}', 'org-other', 'THEIRS', 'Theirs', 5);
  `),
);

const bins = async (main: number | null, loans: number | null) => {
  for (const [warehouse, qty] of [
    [MAIN, main],
    [LOANS, loans],
  ] as const)
    if (qty != null)
      await client.query(`insert into stk_bins values ($1, $2, $3, $4, 1)`, [
        ORG,
        ITEM,
        warehouse,
        qty,
      ]);
};

/** The quantity each place reports as low, in the same order: pages, inbox, notification rule. */
async function everywhere() {
  const pages = await listLowStock(ctx);
  const inbox = await stockLowRule.evaluate(ctx, new Date());
  const rule = (await h.sources.get('stk_reorder')!(tx, ORG)) as Record<string, unknown>[];
  expect(inbox.upserts.map((u) => u.subjectId)).toEqual(
    pages.map((p) => `${p.itemId}:${p.warehouseId}`),
  );
  expect(rule.map((r) => [r.id, Number(r.qty), r.warehouse_name])).toEqual(
    pages.map((p) => [`${p.itemId}:${p.warehouseId}`, p.qty, p.warehouseName]),
  );
  return pages.map((p) => [p.itemCode, p.warehouseName, p.qty, p.reorderLevel]);
}

describe('the default warehouse after a refused change', () => {
  const archive = (warehouse: string) =>
    client.exec(`update stk_warehouses set archived_at = now() where id = '${warehouse}'`);
  const current = () => defaultWarehouseInTx(tx as never, ORG);

  it('stays when the new default no longer exists', async () => {
    expect(await updateWarehouse(ctx, id(99), { isDefault: true })).toBeNull();
    expect(await current()).toBe(MAIN); // not Loans, the oldest active one
  });

  it('stays when the new default is archived, or is archived by the same save', async () => {
    const refused = { code: 'warehouse_archived' };
    await expect(
      updateWarehouse(ctx, LOANS, { isDefault: true, archived: true }),
    ).rejects.toMatchObject(refused);
    await archive(LOANS);
    await expect(updateWarehouse(ctx, LOANS, { isDefault: true })).rejects.toMatchObject(refused);
    const { rows } = await client.query(
      `select id from stk_warehouses where org_id = '${ORG}' and is_default`,
    );
    expect(rows).toEqual([{ id: MAIN }]);
  });

  it('moves when one save restores the warehouse and makes it the default', async () => {
    await archive(LOANS);
    await updateWarehouse(ctx, LOANS, { isDefault: true, archived: false });
    expect(await current()).toBe(LOANS);
  });
});

describe('low stock compares the reorder level with the default warehouse', () => {
  it('level 5, 2 in the default warehouse and 10 on loan: low', async () => {
    await bins(2, 10);
    expect(await everywhere()).toEqual([['SKU', 'Main', 2, 5]]);
  });

  it('is inclusive at the level, and not low above it whatever is elsewhere', async () => {
    await bins(5, 0);
    expect(await everywhere()).toHaveLength(1);
    await client.exec(`update stk_bins set qty = 5.5 where warehouse_id = '${MAIN}'`);
    expect(await everywhere()).toEqual([]);
  });

  it('an item stored only in another warehouse, or nowhere, is low', async () => {
    await bins(null, 10);
    expect(await everywhere()).toEqual([['SKU', 'Main', 0, 5]]);
    await client.exec('truncate stk_bins');
    expect(await everywhere()).toEqual([['SKU', 'Main', 0, 5]]);
  });

  it('without a default warehouse the oldest active one counts', async () => {
    await bins(2, 10);
    await client.exec('update stk_warehouses set is_default = false');
    expect(await everywhere()).toEqual([]);
    await client.exec(`update stk_warehouses set archived_at = now() where id = '${LOANS}'`);
    expect(await everywhere()).toEqual([['SKU', 'Main', 2, 5]]);
  });

  it('archived items, items without a level and orgs without a warehouse are never low', async () => {
    await client.exec(`update stk_items set archived_at = now() where id = '${ITEM}'`);
    expect(await everywhere()).toEqual([]);
    await client.exec('update stk_items set archived_at = null; truncate stk_warehouses');
    expect(await everywhere()).toEqual([]);
  });

  it('an open notice about another warehouse is resolved', async () => {
    await bins(9, 1);
    await client.query(
      `insert into app_notifications (org_id, kind, subject_id, dedupe_key) values ($1, 'stock.low', $2, 'old')`,
      [ORG, `${ITEM}:${LOANS}`],
    );
    expect(await stockLowRule.evaluate(ctx, new Date())).toEqual({ upserts: [], resolve: ['old'] });
  });

  it('the assistant dataset gives the same quantity next to the total', async () => {
    await bins(2, 10);
    const read = async () => {
      const set = stockServer.datasets.find((d) => d.id === 'stock.items')!;
      const cols = set.columns.filter((c) => c.expr).map((c) => `${c.expr} as ${c.name}`);
      const [row] = (await tx.execute(
        sql.raw(`select ${cols.join(', ')} from ${set.from} where t.id = '${ITEM}'`),
      )) as Record<string, unknown>[];
      return [Number(row.qty_on_hand), Number(row.qty_default_warehouse), Number(row.valuation)];
    };
    expect(await read()).toEqual([12, 2, 12]);
    await client.exec('update stk_warehouses set is_default = false');
    expect(await read()).toEqual([12, 10, 12]);
  });
});
