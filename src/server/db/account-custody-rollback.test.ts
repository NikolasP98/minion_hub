import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Spec 204 slice 3 (review 860-m3): every custody migration has a rollback script.
// Apply all, roll back in reverse order, check the schema matches the start, re-apply.
const STEPS: Array<[migration: string, rollback: string]> = [
  ['20261216120000_account_custody.sql', '2026-12-16-account-custody-rollback.sql'],
  [
    '20261216130000_whatsapp_credential_replica.sql',
    '2026-12-16-whatsapp-credential-replica-rollback.sql',
  ],
  [
    '20261216140000_account_custody_placement.sql',
    '2026-12-16-account-custody-placement-rollback.sql',
  ],
  ['20261216150000_account_operations.sql', '2026-12-16-account-operations-rollback.sql'],
];

const file = (dir: string, name: string) =>
  readFileSync(new URL(`../../../supabase/${dir}/${name}`, import.meta.url), 'utf8');

const db = new PGlite();
const schema = async () =>
  (
    await db.query<{ o: string }>(`
      select 'rel:' || c.relname || ':' || c.relkind::text as o from pg_class c
        join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'
      union all
      select 'fn:' || p.oid::regprocedure::text from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
      order by 1`)
  ).rows.map((r) => r.o);
const applyAll = async () => {
  for (const [migration] of STEPS) await db.exec(file('migrations', migration));
};

beforeAll(async () => {
  await db.exec(`
    create role anon; create role authenticated;
    create table public.gateway (id uuid primary key, legacy_server_id text, org_id uuid, name text not null, channel text not null default 'prd');
    create table public.channels (type text, gateway_id uuid, account_id text, tenant_id uuid);
  `);
  await db.exec(file('migrations', '20261204120000_whatsapp_number_claims.sql'));
  await db.exec(file('migrations', '20261209080000_whatsapp_dev_copies.sql'));
});
afterAll(() => db.close());

describe('slice 3 custody migrations: apply, roll back, re-apply', () => {
  it('each rollback undoes its migration and the migrations apply again', async () => {
    const before = await schema();
    await applyAll();
    const applied = await schema();
    expect(applied.length).toBeGreaterThan(before.length);
    for (const [, rollback] of [...STEPS].reverse()) await db.exec(file('scripts', rollback));
    expect(await schema()).toEqual(before);
    await applyAll();
    expect(await schema()).toEqual(applied);
  });
});
