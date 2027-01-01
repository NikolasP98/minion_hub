import { PGlite } from '@electric-sql/pglite';
import { is, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, type AnyPgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { docAuditLog } from '$server/db/pg-activity-schema';
import {
  finInvoiceItems,
  finProductCategories,
  finProductComponents,
  finProducts,
} from '$server/db/pg-finance-schema';
import {
  stkBins,
  stkConsumption,
  stkItemComponents,
  stkItems,
  stkWarehouses,
} from '$server/db/pg-schema/stock';

/** Catalog saves on real SQL (PGlite): everything is stored, or nothing is. */

const client = new PGlite();
const db = drizzle(client);
const ORG = 'org-catalog';
const ctx = { db, tenantId: ORG } as unknown as CoreCtx;

vi.mock('$server/db/with-org-core', async (original) => ({
  ...(await original<typeof import('$server/db/with-org-core')>()),
  withOrgCore: (_scope: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    db.transaction((tx) =>
      fn(
        new Proxy(tx, {
          // Production's postgres-js driver returns rows from `execute`; PGlite wraps them.
          get: (source, key, receiver) =>
            key === 'execute'
              ? async (q: SQL) => (await source.execute(q)).rows
              : Reflect.get(source, key, receiver),
        }),
      ),
    ),
}));
const sync = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./scheduling-catalog-sync', () => ({ syncEventTypeForSellable: sync }));
vi.mock('./modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('./rbac.service', async (original) => ({
  ...(await original<typeof import('./rbac.service')>()),
  requireOrgCapability: async () => undefined,
}));
vi.mock('$server/auth/core-ctx', async (original) => ({
  ...(await original<typeof import('$server/auth/core-ctx')>()),
  getCoreCtx: async () => ctx,
}));

import { createSellable, updateSellable } from './pos.service';
import { PUT } from '../../routes/api/pos/sellables/[id]/components/+server';

const actor = { id: null, name: 'Fixture' };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [PACK, OLD, NEW, NESTED, PEEL] = [1, 2, 3, 4, 5].map(id);
const [GEL, GAUZE, NOT_STOCK, MISSING] = [11, 12, 13, 99].map(id);

const tables: AnyPgTable[] = [
  docAuditLog,
  finInvoiceItems,
  finProductCategories,
  finProductComponents,
  finProducts,
  stkBins,
  stkConsumption,
  stkItemComponents,
  stkItems,
  stkWarehouses,
];
const dialect = new PgDialect();
const defaultOf = (value: unknown) => {
  if (value === undefined) return '';
  if (is(value, SQL)) return ` default ${dialect.sqlToQuery(value).sql}`;
  return ` default '${typeof value === 'object' ? JSON.stringify(value) : String(value)}'`;
};
beforeAll(async () => {
  for (const table of tables) {
    const { name, columns } = getTableConfig(table);
    await client.exec(
      `create table "${name}" (${columns
        .map((c) => `"${c.name}" ${c.getSQLType()}${defaultOf(c.default)}`)
        .join(',')})`,
    );
  }
  await client.exec(`
    create unique index product_code on fin_products (org_id, code);
    create unique index category_name on fin_product_categories (org_id, name);
    create unique index component on fin_product_components (org_id, bundle_product_id, child_product_id);
    create unique index item_code on stk_items (org_id, code);
    create unique index recipe_row on stk_consumption (org_id, fin_product_id, item_id);
  `);
}, 30_000);
afterAll(() => client.close());
beforeEach(async () => {
  sync.mockClear();
  await client.exec(`
    truncate ${tables.map((t) => getTableConfig(t).name).join(',')};
    insert into fin_products (id, org_id, code, name, kind, unit_price, metadata) values
      ('${PACK}', '${ORG}', 'PACK', 'Pack', 'service', 300, '{"packageValidityDays": 90}'),
      ('${OLD}', '${ORG}', 'OLD', 'Old service', 'service', 100, '{}'),
      ('${NEW}', '${ORG}', 'NEW', 'New service', 'service', 100, '{}'),
      ('${NESTED}', '${ORG}', 'DUO', 'Other pack', 'service', 200, '{}'),
      ('${PEEL}', '${ORG}', 'PEEL', 'Peel', 'service', 80, '{}');
    insert into fin_product_components (org_id, bundle_product_id, child_product_id, qty, line_no) values
      ('${ORG}', '${PACK}', '${OLD}', 3, 0), ('${ORG}', '${NESTED}', '${NEW}', 1, 0);
    insert into stk_items (id, org_id, code, name, uom, is_stock_item) values
      ('${GEL}', '${ORG}', 'GEL', 'Gel', 'ml', true),
      ('${GAUZE}', '${ORG}', 'GAUZE', 'Gauze', 'unit', true),
      ('${NOT_STOCK}', '${ORG}', 'FEE', 'Fee', 'unit', false);
    insert into stk_consumption (org_id, fin_product_id, item_id, qty_per_unit, note) values
      ('${ORG}', '${PEEL}', '${GEL}', 2, 'thin layer'), ('${ORG}', '${PEEL}', '${GAUZE}', 1, null);
  `);
});

const rows = async (query: string) => (await client.query<Record<string, unknown>>(query)).rows;
const recipeOf = (product: string) =>
  rows(`select i.code, c.qty_per_unit::float8 as qty, c.note from stk_consumption c
    join stk_items i on i.id = c.item_id where c.fin_product_id = '${product}' order by 1`);

describe('creating a product with its own stock item', () => {
  const serum = {
    name: 'Serum',
    code: 'SER',
    category: 'Retail',
    unitPrice: 60,
    kind: 'product' as const,
    trackStock: true,
  };
  const stored = async () => ({
    products: await rows(`select code from fin_products where code = 'SER'`),
    items: await rows(`select code from stk_items where code = 'SER'`),
    categories: await rows(`select name from fin_product_categories`),
    audit: await rows(`select ref_type from doc_audit_log`),
  });

  it('stores nothing when a recipe row is refused, and the same save works afterwards', async () => {
    const before = await stored();
    await expect(
      createSellable(ctx, { ...serum, consumption: [{ itemId: MISSING, qtyPerUnit: 1 }] }, actor),
    ).rejects.toMatchObject({ code: 'item_not_found' });
    expect(await stored()).toEqual(before);

    const { productId } = await createSellable(ctx, serum, actor);
    expect(await recipeOf(productId)).toEqual([{ code: 'SER', qty: 1, note: null }]);
  });

  it('refuses a stock item code that is taken instead of adopting that item', async () => {
    await client.exec(
      `insert into stk_items (org_id, code, name, uom) values ('${ORG}', 'SER', 'Someone else''s', 'ml')`,
    );
    await expect(createSellable(ctx, serum, actor)).rejects.toMatchObject({
      code: 'stock_code_taken',
    });
    expect((await stored()).products).toEqual([]);
  });

  it('still links an item the operator chose', async () => {
    const { productId } = await createSellable(
      ctx,
      { ...serum, trackStock: undefined, itemId: GEL },
      actor,
    );
    expect(await recipeOf(productId)).toEqual([{ code: 'GEL', qty: 1, note: null }]);
  });
});

describe('editing a recipe', () => {
  it.each([MISSING, NOT_STOCK])(
    'keeps the product and the whole old recipe on a refused row',
    async (bad) => {
      const before = await recipeOf(PEEL);
      await expect(
        updateSellable(
          ctx,
          PEEL,
          {
            name: 'Renamed',
            consumption: [
              { itemId: GEL, qtyPerUnit: 9 },
              { itemId: bad, qtyPerUnit: 1 },
            ],
          },
          actor,
        ),
      ).rejects.toMatchObject({ code: expect.stringMatching(/item/) });
      expect(await recipeOf(PEEL)).toEqual(before);
      expect(await rows(`select name from fin_products where id = '${PEEL}'`)).toEqual([
        { name: 'Peel' },
      ]);
      expect(await rows('select ref_id from doc_audit_log')).toEqual([]);
    },
  );

  it('replaces the whole recipe and records the change', async () => {
    await updateSellable(ctx, PEEL, { consumption: [{ itemId: GEL, qtyPerUnit: 4 }] }, actor);
    expect(await recipeOf(PEEL)).toEqual([{ code: 'GEL', qty: 4, note: null }]);
    expect(await rows('select op from doc_audit_log')).toEqual([{ op: 'update' }]);
  });
});

describe('PUT package contents', () => {
  const put = async (product: string, body: unknown) => {
    const response = await PUT({
      locals: {},
      params: { id: product },
      request: new Request('https://fixture.invalid/', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    } as never);
    return { status: response.status, body: await response.json() };
  };
  const pack = async () => ({
    services: await rows(
      `select id, child_product_id, qty::float8 as qty from fin_product_components where bundle_product_id = '${PACK}' order by line_no`,
    ),
    validity: (await rows(`select metadata from fin_products where id = '${PACK}'`))[0].metadata,
  });

  it('keeps the old services and validity when the new service is itself a package', async () => {
    const before = await pack();
    const refused = await put(PACK, {
      components: [{ childProductId: NESTED, qty: 1 }],
      packageValidityDays: 30,
    });
    expect(refused).toMatchObject({ status: 400, body: { code: 'bundle_nested' } });
    expect(await pack()).toEqual(before);
    expect(sync).not.toHaveBeenCalled();
  });

  it('a service inside a package cannot become a package', async () => {
    const refused = await put(OLD, { components: [{ childProductId: NEW, qty: 1 }] });
    expect(refused).toMatchObject({ status: 400, body: { code: 'bundle_nested' } });
  });

  it('keeps the row of an unchanged service, and accepts validity alone and an empty set', async () => {
    const [kept] = (await pack()).services;
    await put(PACK, {
      components: [
        { childProductId: OLD, qty: 5 },
        { childProductId: PEEL, qty: 1 },
      ],
    });
    const { services } = await pack();
    expect(services).toEqual([
      { ...kept, qty: 5 },
      { id: expect.any(String), child_product_id: PEEL, qty: 1 },
    ]);

    await put(PACK, { packageValidityDays: null });
    expect(await pack()).toEqual({ services, validity: { packageValidityDays: null } });

    expect((await put(PACK, { components: [] })).status).toBe(200);
    expect((await pack()).services).toEqual([]);
    expect(sync).toHaveBeenCalledTimes(2);
  });
});
