import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDisposablePostgres } from '../../../scripts/qc/disposable-postgres';

/**
 * Spec 204 S3-T1 on real PostgreSQL: concurrent acquires on separate backends. The first
 * acquire holds its transaction open until the second is observed waiting on a lock, so the
 * race is deterministic rather than probabilistic. Synthetic org, gateway and number only.
 */
type Client = ReturnType<typeof postgres>;
let harness: Awaited<ReturnType<typeof openDisposablePostgres>>;
let owner: Client;
let a: Client;
let b: Client;
const schema = `qc_job_stock_${randomUUID().replaceAll('-', '')}`;
const ORG = '10000000-0000-4000-8000-000000000204';
const POOL = '30000000-0000-4000-8000-000000000204';
const NUMBER = '51900000204';
const holder = (task: string) =>
  JSON.stringify({ node: `node-${task}`, task, container: `ctr-${task}`, nonce: `boot-${task}` });
const migrationFiles = [
  '20261204120000_whatsapp_number_claims.sql',
  '20261216120000_account_custody.sql',
] as const;

async function until(check: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Custody fixture did not reach the lock-wait boundary');
}

function acquire(client: Client, task: string, account: string, expected: number) {
  return client<{ outcome: string; generation: string | null }[]>`
    SELECT outcome, generation FROM account_custody_acquire(${ORG}::uuid, 'whatsapp', ${account},
      'prd', ${NUMBER}, ${POOL}::uuid, ${holder(task)}::text::jsonb, ${expected}::bigint, 30)`;
}

/** Runs `first` in an open transaction, starts `second` on another backend, waits until it
 *  blocks on a lock, then commits `first` and returns both outcomes. */
async function race(first: (tx: Client) => Promise<unknown>, second: () => Promise<unknown>) {
  let commit!: () => void;
  const gate = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let firstResult: unknown;
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const firstTx = a.begin(async (tx) => {
    firstResult = await first(tx as unknown as Client);
    entered();
    await gate;
  });
  await inside;
  // postgres.js queries run only once awaited: Promise.resolve adopts (and so sends) it now.
  const secondResult = Promise.resolve(second());
  try {
    await until(async () => {
      // The pool reconnects idle clients, so match the waiting backend by its statement.
      const [row] = await owner<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND query LIKE '%account_custody_acquire%'`;
      return row?.waiting === 1;
    });
  } finally {
    commit();
    await firstTx;
  }
  return [firstResult, await secondResult] as const;
}

beforeAll(async () => {
  harness = await openDisposablePostgres();
  owner = harness.owner;
  await owner.unsafe(`CREATE SCHEMA "${schema}";
    CREATE TABLE "${schema}".gateway (id uuid PRIMARY KEY);
    INSERT INTO "${schema}".gateway VALUES ('${POOL}');
    COMMENT ON SCHEMA "${schema}" IS 'minion-360-fixture:${schema}'`);
  for (const file of migrationFiles) {
    const source = readFileSync(
      new URL(`../../../supabase/migrations/${file}`, import.meta.url),
      'utf8',
    );
    await owner.unsafe(
      `SET search_path TO "${schema}"; ${source.replaceAll('public.', `"${schema}".`)}`,
    );
  }
  owner = harness.createConnection(schema);
  a = harness.createConnection(schema);
  b = harness.createConnection(schema);
});

beforeEach(async () => {
  await owner`TRUNCATE account_custody, whatsapp_number_claims`;
});

afterAll(async () => {
  await harness?.owner.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await harness?.close();
});

describe('native account custody compare-and-set', () => {
  it('races two first acquires for one account on separate backends and exactly one wins generation 1', async () => {
    const [first, second] = await race(
      (tx) => acquire(tx, 'task-a', NUMBER, 0),
      () => acquire(b, 'task-b', NUMBER, 0),
    );
    expect(first).toEqual([{ outcome: 'acquired', generation: '1' }]);
    expect(second).toEqual([{ outcome: 'held', generation: '1' }]);
    expect(await owner`SELECT holder_task_id, generation::int FROM account_custody`).toEqual([
      { holder_task_id: 'task-a', generation: 1 },
    ]);
  });

  it('races two account keys sharing one provider claim and exactly one holds the number', async () => {
    const [first, second] = await race(
      (tx) => acquire(tx, 'task-a', NUMBER, 0),
      () => acquire(b, 'task-b', 'second-key', 0),
    );
    expect(first).toEqual([{ outcome: 'acquired', generation: '1' }]);
    expect(second).toEqual([{ outcome: 'claim_conflict', generation: null }]);
    expect(await owner`SELECT gateway_id, account_id FROM whatsapp_number_claims`).toEqual([
      { gateway_id: POOL, account_id: NUMBER },
    ]);
  });

  it('races two acquires of a released row and exactly one advances the generation by one', async () => {
    await acquire(owner, 'task-a', NUMBER, 0);
    await owner`SELECT * FROM account_custody_release(${ORG}::uuid, 'whatsapp', ${NUMBER}, 'prd',
      ${holder('task-a')}::text::jsonb, 1, '{}'::text::jsonb)`;
    const [first, second] = await race(
      (tx) => acquire(tx, 'task-b', NUMBER, 1),
      () => acquire(b, 'task-c', NUMBER, 1),
    );
    expect(first).toEqual([{ outcome: 'acquired', generation: '2' }]);
    expect(second).toEqual([{ outcome: 'held', generation: '2' }]);
    // The loser's stale renew and release are refused at the database.
    expect(
      await owner`SELECT outcome FROM account_custody_renew(${ORG}::uuid, 'whatsapp', ${NUMBER},
        'prd', ${holder('task-c')}::text::jsonb, 2, 30)`,
    ).toEqual([{ outcome: 'refused' }]);
    expect(
      await owner`SELECT outcome FROM account_custody_release(${ORG}::uuid, 'whatsapp', ${NUMBER},
        'prd', ${holder('task-a')}::text::jsonb, 1, '{}'::text::jsonb)`,
    ).toEqual([{ outcome: 'refused' }]);
  });
});
