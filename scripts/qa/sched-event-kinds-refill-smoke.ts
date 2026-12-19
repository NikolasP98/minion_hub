#!/usr/bin/env bun
/** Exercise the event kinds refill and its rollback on the disposable hosted QA database only.
 *  All fixtures roll back. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { DEFAULT_EVENT_KINDS } from '../../src/server/services/scheduling-default-kinds';
import { validateQaDatabaseUrl } from './qa-database-guard';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Hosted disposable QA only');
const url = validateQaDatabaseUrl(process.env.SUPABASE_DB_URL);
const sql = postgres(url.href, { max: 1, prepare: false, onnotice: () => {} });
const read = (path: string) =>
  readFileSync(new URL('../../supabase/' + path, import.meta.url), 'utf8');
const version = '20261210130000';
const refill = read(`migrations/${version}_sched_event_kinds_refill.sql`);
const rollbackSql = read('scripts/2026-12-10-sched-event-kinds-refill-rollback.sql');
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
    console.log('Event kinds refill — ' + name + ': PASS (rolled back)');
  }
}

const org = async (tx: postgres.TransactionSql, name: string) =>
  (await tx`insert into public.organizations (name) values (${name}) returning id::text as id`)[0]
    .id as string;
const kindsOf = (tx: postgres.TransactionSql, orgId: string) => tx`
  select id::text, name, color, position, is_default from public.sched_event_kinds
  where org_id = ${orgId} order by position, name
`;
const allKindIds = async (tx: postgres.TransactionSql) =>
  new Set((await tx`select id::text from public.sched_event_kinds`).map((r) => r.id as string));
const audited = async (tx: postgres.TransactionSql, orgId?: string) =>
  (
    await tx`
      select ref_id::text, org_id from public.doc_audit_log
      where ref_type = 'sched_event_kind' and op = 'create'
        and changes @> ${JSON.stringify([{ field: 'migration', new: version }])}::text::jsonb
        ${orgId ? tx`and org_id = ${orgId}` : tx``}
    `
  ).map((r) => r.ref_id as string);

try {
  const [database] = await sql`
    select shobj_description(oid, 'pg_database') as marker from pg_database
    where datname = current_database()
  `;
  assert.equal(database?.marker, 'minion-hub-qa:v1');
  assert.equal(
    (await sql`select 1 from public.hub_migrations where version = ${version}`).length,
    1,
    'The normal disposable QA bootstrap must record the refill version',
  );

  await inFixture(
    'org with zero kinds gets the four defaults, one default, all audited',
    async (tx) => {
      const id = await org(tx, 'QA refill empty');
      await tx.unsafe(refill);
      const kinds = await kindsOf(tx, id);
      assert.deepEqual(
        kinds.map(({ name, color, position, is_default }) => ({
          name,
          color,
          position,
          is_default,
        })),
        DEFAULT_EVENT_KINDS.map((k, i) => ({
          name: k.name,
          color: k.color,
          position: i,
          is_default: k.isDefault,
        })),
      );
      assert.equal(kinds.filter((k) => k.is_default).length, 1);
      assert.deepEqual((await audited(tx, id)).sort(), kinds.map((k) => k.id as string).sort());
    },
  );

  await inFixture('org that already has a kind is unchanged and unaudited', async (tx) => {
    const id = await org(tx, 'QA refill has kind');
    await tx`
      insert into public.sched_event_kinds (org_id, name, color, position, is_default)
      values (${id}, 'QA Custom Kind', '#123456', 7, false)
    `;
    const before = await kindsOf(tx, id);
    await tx.unsafe(refill);
    assert.deepEqual([...(await kindsOf(tx, id))], [...before]);
    assert.deepEqual(await audited(tx, id), []);
  });

  await inFixture('a second run inserts nothing', async (tx) => {
    const id = await org(tx, 'QA refill twice');
    await tx.unsafe(refill);
    const kinds = await allKindIds(tx);
    const audit = await audited(tx);
    assert.equal((await kindsOf(tx, id)).length, 4);
    await tx.unsafe(refill);
    assert.deepEqual(await allKindIds(tx), kinds);
    assert.deepEqual((await audited(tx)).sort(), audit.sort());
  });

  await inFixture('the rollback removes exactly the audited kinds', async (tx) => {
    const filled = await org(tx, 'QA refill rollback filled');
    const kept = await org(tx, 'QA refill rollback kept');
    await tx`
      insert into public.sched_event_kinds (org_id, name, color, position, is_default)
      values (${kept}, 'QA Kept Kind', '#123456', 0, true)
    `;
    await tx.unsafe(refill);
    // Added after the fill, so not audited: the rollback must leave it.
    const [later] = await tx`
      insert into public.sched_event_kinds (org_id, name, color, position, is_default)
      values (${filled}, 'QA Added Later', '#654321', 9, false) returning id::text
    `;
    const before = await allKindIds(tx);
    const removable = await audited(tx);
    assert.ok(removable.length >= 4, 'the fill audited the filled org');
    await tx.unsafe(rollbackSql);
    const after = await allKindIds(tx);
    assert.deepEqual(after, new Set([...before].filter((id) => !removable.includes(id))));
    assert.ok(after.has(later.id as string));
    assert.equal((await kindsOf(tx, kept)).length, 1);
    const deletions = await tx`
      select ref_id::text from public.doc_audit_log
      where ref_type = 'sched_event_kind' and op = 'delete'
        and changes @> ${JSON.stringify([{ field: 'migration', old: version }])}::text::jsonb
    `;
    const removed = [...before].filter((id) => !after.has(id));
    assert.deepEqual(deletions.map((r) => r.ref_id as string).sort(), removed.sort());
    await tx.unsafe(rollbackSql);
    assert.deepEqual(await allKindIds(tx), after, 'a second rollback deletes nothing');
  });
} finally {
  await sql.end({ timeout: 5 });
}
