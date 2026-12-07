import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';

const db = new PGlite();
const actor = randomUUID();
const warehouse = randomUUID();
const item = randomUUID();
const foreignItem = randomUUID();
const count = randomUUID();
const line = randomUUID();
const entry = randomUUID();

beforeAll(async () => {
  await db.exec(`
    create role app_ledger; create role anon; create role authenticated; create role service_role;
    create table stk_entries(id uuid primary key, org_id text not null, unique(org_id,id));
    create table stk_items(id uuid primary key, org_id text not null);
    create table stk_warehouses(id uuid primary key, org_id text not null);
    create table stk_entry_lines(id uuid primary key, org_id text not null, entry_id uuid, item_id uuid);
    insert into stk_entries values ('${entry}', 'a');
    insert into stk_items values ('${item}', 'a'), ('${foreignItem}', 'b');
    insert into stk_warehouses values ('${warehouse}', 'a');
  `);
  await db.exec(
    readFileSync(
      new URL('../../../supabase/migrations/20261206153000_stock_checkpoints.sql', import.meta.url),
      'utf8',
    ),
  );
});

afterAll(async () => db.close());

it('keeps locked count lines immutable and keeps skips isolated and append-only', async () => {
  await db.exec(
    `set role app_ledger; set app.current_org_id = 'a'; set app.current_profile_id = '${actor}';`,
  );
  await db.query(
    `insert into stk_counts (id,org_id,warehouse_id,human_id,counted_at,created_by)
    values ($1,'a',$2,'CNT-1','2026-11-18T21:00Z',$3)`,
    [count, warehouse, actor],
  );
  const lock = () =>
    db.query(`update stk_counts set status='locked', locked_by=$2, locked_at=now() where id=$1`, [
      count,
      actor,
    ]);
  await expect(lock()).rejects.toThrow('count_incomplete');
  const insert = (itemId: string) =>
    db.query(
      `insert into stk_count_lines (id,org_id,count_id,item_id,warehouse_id,counted_qty,system_qty)
    values ($1,'a',$2,$3,$4,10,10)`,
      [line, count, itemId, warehouse],
    );
  await expect(insert(foreignItem)).rejects.toThrow('foreign key');
  await insert(item);
  await lock();
  await expect(
    db.query(`update stk_count_lines set counted_qty=11 where id=$1`, [line]),
  ).rejects.toThrow('count_locked');
  await expect(db.query(`delete from stk_counts where id=$1`, [count])).rejects.toThrow(
    'count_locked',
  );
  await db.query(
    `insert into stk_checkpoint_skips
    (org_id,count_line_id,entry_id,item_id,warehouse_id,qty_delta,phase,physical_at)
    values ('a',$1,$2,$3,$4,-2,'submit','2026-11-18T21:00Z')`,
    [line, entry, item, warehouse],
  );
  await expect(db.query('delete from stk_checkpoint_skips')).rejects.toThrow('permission denied');
  await db.exec(`set app.current_org_id = 'b'`);
  expect((await db.query('select id from stk_checkpoint_skips')).rows).toEqual([]);
  expect((await db.query('select id from stk_counts')).rows).toEqual([]);
});
