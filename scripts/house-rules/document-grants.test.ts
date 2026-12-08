import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, expect, it } from 'vitest';

const migration = readFileSync(
  new URL('../../supabase/migrations/20261120130000_pos_documents_no_delete.sql', import.meta.url),
  'utf8',
);
let db: PGlite;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE ROLE app_ledger;
    CREATE TABLE pos_tickets(id bigint);
    CREATE TABLE pos_ticket_lines(id bigint);
    CREATE TABLE pos_payments(id bigint);
    CREATE TABLE stk_ledger(id bigint, value_delta numeric);
    GRANT ALL ON pos_tickets, pos_ticket_lines, pos_payments TO app_ledger;
    GRANT SELECT, INSERT, DELETE, TRUNCATE ON stk_ledger TO app_ledger;
    GRANT UPDATE(value_delta) ON stk_ledger TO app_ledger;
    GRANT TRUNCATE ON stk_ledger TO service_role;
  `);
});
afterEach(async () => db.close());

it('removes effective table and column privileges while retaining the approved writer operations', async () => {
  await db.exec(migration);
  const { rows } = await db.query(`
    select has_any_column_privilege('app_ledger', 'stk_ledger', 'UPDATE') as update,
           has_table_privilege('app_ledger', 'stk_ledger', 'DELETE') as delete,
           has_table_privilege('app_ledger', 'stk_ledger', 'TRUNCATE') as app_truncate,
           has_table_privilege('service_role', 'stk_ledger', 'TRUNCATE') as api_truncate,
           has_table_privilege('app_ledger', 'stk_ledger', 'SELECT') as ledger_select,
           has_table_privilege('app_ledger', 'stk_ledger', 'INSERT') as ledger_insert,
           has_table_privilege('app_ledger', 'pos_tickets', 'UPDATE') as pos_update
  `);
  expect(rows).toEqual([
    {
      update: false,
      delete: false,
      app_truncate: false,
      api_truncate: false,
      ledger_select: true,
      ledger_insert: true,
      pos_update: true,
    },
  ]);
});

it('fails rather than approving a surviving privilege from a parent role', async () => {
  await db.exec(
    'CREATE ROLE prior_maintenance; GRANT DELETE ON stk_ledger TO prior_maintenance; GRANT prior_maintenance TO app_ledger',
  );
  await expect(db.exec(migration)).rejects.toThrow(/retains forbidden privileges/);
});
