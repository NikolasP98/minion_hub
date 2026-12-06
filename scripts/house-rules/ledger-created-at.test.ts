import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, expect, it } from 'vitest';

const expand = readFileSync(
  new URL('../../supabase/migrations/20261120140000_stk_ledger_created_at.sql', import.meta.url),
  'utf8',
);

let db: PGlite;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(`
		CREATE TABLE stk_entries(id text PRIMARY KEY, org_id text, created_at timestamptz);
		CREATE TABLE stk_ledger(id bigint PRIMARY KEY, org_id text, entry_id text, posted_at timestamptz);
		INSERT INTO stk_entries VALUES ('entry-a', 'a', '2026-04-05T00:00:00Z'),
			('entry-b', 'b', '2026-04-07T00:00:00Z');
		INSERT INTO stk_ledger VALUES (11, 'a', 'entry-a', '2026-04-01T00:00:00Z'),
			(12, 'a', 'missing', '2026-04-03T00:00:00Z'),
			(13, 'a', 'entry-b', '2026-04-04T00:00:00Z'),
			(14, 'a', 'missing', NULL);
	`);
});
afterEach(async () => db.close());

it('expands without touching any historical timestamp, even with imperfect inputs', async () => {
  await expect(db.transaction(async (tx) => await tx.exec(expand))).resolves.toBeDefined();
  const result = await db.query('SELECT id, created_at FROM stk_ledger ORDER BY id');
  expect(result.rows.map((row) => Object.values(row)[1])).toEqual([null, null, null, null]);
});

it('uses transaction start, explicitly not wall-clock insertion time, for new omitted columns', async () => {
  await db.exec('DELETE FROM stk_ledger WHERE id IN (13, 14)');
  await db.exec(expand);
  const times = await db.transaction(async (tx) => {
    await tx.exec('SELECT pg_sleep(0.02)');
    return tx.query(`INSERT INTO stk_ledger(id, org_id, entry_id, posted_at)
			VALUES (20, 'a', 'entry-a', clock_timestamp())
			RETURNING created_at = transaction_timestamp() AS tx_start, created_at < posted_at AS before_insert`);
  });
  expect(times.rows).toEqual([{ tx_start: true, before_insert: true }]);
});

it('never takes a timestamp from an entry in another organization', async () => {
  await db.exec('DELETE FROM stk_ledger WHERE id = 14');
  await db.exec(expand);
  const result = await db.query('SELECT created_at FROM stk_ledger WHERE id = 13');
  expect(result.rows).toEqual([{ created_at: null }]);
});

const batchSql = readFileSync(new URL('./ledger-created-at-batch.sql', import.meta.url), 'utf8');
const runPage = async (first: number, last: number, size: number) =>
  (await db.query(batchSql, [first, last, size])).rows;

it('fills same-org and missing-entry rows by page and replays without changing estimates', async () => {
  await db.exec(expand);
  expect(await runPage(11, 14, 2)).toEqual([{ last: '12', examined: 2, updated: 2, blockers: [] }]);
  expect(await runPage(11, 14, 2)).toEqual([{ last: '12', examined: 2, updated: 0, blockers: [] }]);
  const { rows } = await db.query<{ created_at: Date }>(
    'SELECT created_at FROM stk_ledger WHERE id IN (11, 12) ORDER BY id',
  );
  expect(rows.map((row) => row.created_at.toISOString())).toEqual([
    '2026-04-05T00:00:00.000Z',
    '2026-04-03T00:00:00.000Z',
  ]);
});

it('reports both kinds of blocked historical row and commits no changes for that page', async () => {
  await db.exec(expand);
  expect(await runPage(11, 14, 4)).toEqual([
    {
      last: '14',
      examined: 4,
      updated: 0,
      blockers: [
        { id: '13', reason: 'entry_org_mismatch' },
        { id: '14', reason: 'unfillable' },
      ],
    },
  ]);
  expect((await db.query('SELECT created_at FROM stk_ledger ORDER BY id')).rows).toEqual(
    Array.from({ length: 4 }, () => ({ created_at: null })),
  );
});

it('can finish the preflight-sized ledger in a single bounded statement', async () => {
  await db.exec(`
    DELETE FROM stk_ledger;
    INSERT INTO stk_ledger (id, org_id, entry_id, posted_at)
    SELECT id, 'a', 'entry-a', '2026-04-01T00:00:00Z' FROM generate_series(1, 2208) AS rows(id);
  `);
  await db.exec(expand);
  expect(await runPage(1, 2208, 2500)).toEqual([
    { last: '2208', examined: 2208, updated: 2208, blockers: [] },
  ]);
  expect(await runPage(1, 2208, 2500)).toEqual([
    { last: '2208', examined: 2208, updated: 0, blockers: [] },
  ]);
});
