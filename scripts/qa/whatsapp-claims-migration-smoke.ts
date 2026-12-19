#!/usr/bin/env bun
/** Exercise the repair on the disposable hosted QA database only. All fixtures roll back. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { validateQaDatabaseUrl } from './qa-database-guard';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Hosted disposable QA only');
const url = validateQaDatabaseUrl(process.env.SUPABASE_DB_URL);
const sql = postgres(url.href, { max: 1, prepare: false, onnotice: () => {} });
const fromMigrations = (filename: string) =>
  readFileSync(new URL('../../supabase/migrations/' + filename, import.meta.url), 'utf8');
const repair = fromMigrations('20261210012000_whatsapp_number_claims_repair.sql');
const scheduling = fromMigrations('20261204120000_sched_event_kinds_default_fill.sql');
const legacyVersion = '20261204120000';
const repairVersion = '20261210012000';
const rollback = new Error('roll back owned fixture');

async function inFixture(name: string, run: (tx: postgres.TransactionSql) => Promise<void>) {
  try {
    await sql.begin(async (tx) => {
      await tx`set local lock_timeout = '5s'`;
      await run(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
    console.log('WhatsApp primary claims repair — ' + name + ': PASS (rolled back)');
  }
}

async function verifyAccess(tx: postgres.TransactionSql) {
  const [access] = await tx`
    select relrowsecurity as rls, relforcerowsecurity as forced,
      (select count(*)::int from pg_policy where polrelid = c.oid) as policies,
      has_any_column_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES') as anon,
      has_any_column_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES') as authenticated
    from pg_class c where c.oid = 'public.whatsapp_number_claims'::regclass
  `;
  assert.deepEqual(access, {
    rls: true,
    forced: true,
    policies: 0,
    anon: false,
    authenticated: false,
  });
}

try {
  const [database] = await sql`
    select shobj_description(oid, 'pg_database') as marker from pg_database
    where datname = current_database()
  `;
  assert.equal(database?.marker, 'minion-hub-qa:v1');
  assert.equal(
    (
      await sql`select version from public.hub_migrations where version in (${legacyVersion}, ${repairVersion})`
    ).length,
    2,
    'The normal disposable QA bootstrap must record both distinct versions',
  );

  await inFixture('scheduling recorded, claims missing', async (tx) => {
    // Recreate the failing clean starting state under the existing legacy receipt.
    await tx`delete from public.hub_migrations where version = ${repairVersion}`;
    await tx`alter table public.whatsapp_number_claims rename to qa_saved_whatsapp_number_claims`;
    const [{ id }] =
      await tx`insert into public.organizations (name) values ('QA claims replay') returning id`;
    await tx.unsafe(scheduling);
    const kinds = () => tx`
      select name, is_default from public.sched_event_kinds where org_id = ${id} order by position
    `;
    const before = await kinds();
    assert.deepEqual(
      [...before],
      [
        { name: 'Appointment', is_default: true },
        { name: 'Block', is_default: false },
        { name: 'Meeting', is_default: false },
        { name: 'Internal', is_default: false },
      ],
    );
    await tx.unsafe(repair);
    await verifyAccess(tx);
    assert.equal((await tx`select 1 from public.whatsapp_number_claims`).length, 0);
    assert.deepEqual([...(await kinds())], [...before]);
  });

  await inFixture('legacy table and incumbent claim already present', async (tx) => {
    await tx`delete from public.hub_migrations where version = ${repairVersion}`;
    const [{ id }] = await tx`
      insert into public.gateway (name, url) values ('QA claims replay', 'ws://127.0.0.1:1') returning id
    `;
    await tx`
      insert into public.whatsapp_number_claims (number, gateway_id, account_id)
      values ('12025550183', ${id}, 'qa-only')
    `;
    const claims = () => tx`
      select number, gateway_id, account_id, claimed_at from public.whatsapp_number_claims
    `;
    const before = await claims();
    assert.equal(before.length, 1);
    await tx.unsafe(repair);
    await verifyAccess(tx);
    assert.deepEqual([...(await claims())], [...before]);
  });

  await inFixture('already correct and uniquely recorded', async (tx) => {
    const identity = () => tx`select 'public.whatsapp_number_claims'::regclass::oid as oid`;
    const before = await identity();
    await tx.unsafe(repair);
    await verifyAccess(tx);
    assert.deepEqual([...(await identity())], [...before]);
    assert.equal((await tx`select 1 from public.whatsapp_number_claims`).length, 0);
  });

  await inFixture('incompatible existing shape refused', async (tx) => {
    await tx`alter table public.whatsapp_number_claims add column drift text`;
    await assert.rejects(
      tx.savepoint((savepoint) => savepoint.unsafe(repair)),
      /Incompatible whatsapp_number_claims columns/,
    );
    const [{ present }] = await tx`
      select exists (select 1 from pg_attribute
        where attrelid = 'public.whatsapp_number_claims'::regclass and attname = 'drift') as present
    `;
    assert.equal(present, true, 'The repair did not change the incumbent drift');
  });
} finally {
  await sql.end({ timeout: 5 });
}
