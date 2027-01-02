import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const entry = vi.hoisted(() => ({ db: vi.fn() }));
const ent = vi.hoisted(() => ({ enforced: false, check: vi.fn() }));
vi.mock('$server/services/entitlements.service', () => ({
  isEnforced: () => ent.enforced,
  orgFeatureCheck: ent.check,
  skippedField: (n: number) => (n ? { skippedByEntitlement: n } : {}),
}));
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: entry.db,
  getOrgTransactionDb: (db: unknown) => db,
}));
import {
  advanceJob,
  drainJobs,
  quiesceJobs,
  cancelJobsByRef,
  enqueueJob,
  registerJobHandler,
  RetryableJobError,
  runTick,
  type AdvanceResult,
} from './bg-runtime';

const client = new PGlite();
const database = drizzle(client);
const migration = readFileSync(
  new URL(
    '../../../supabase/migrations/20260909090100_bg_job_lease_generation.sql',
    import.meta.url,
  ),
  'utf8',
);
const NOW = 1_800_000_000_000;
const type = 'lease-fixture';
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function until(check: () => boolean) {
  for (let n = 0; n < 1_000; n++) {
    if (check()) return;
    await nextTurn();
  }
  throw new Error('Fixture condition did not settle');
}
async function row(id: string) {
  const result = await client.query<{
    status: string;
    lease_generation: number;
    lease_until: number | null;
    cursor: string | null;
  }>('SELECT * FROM bg_jobs WHERE id=$1', [id]);
  return result.rows[0];
}
async function seed(jobType = type) {
  return enqueueJob({
    tenantId: 'tenant-a',
    type: jobType,
    refId: 'ref-a',
    cursor: { initial: true },
  });
}
function handler(jobType = type) {
  const pending = deferred<AdvanceResult>();
  const advance = vi.fn(() => pending.promise);
  registerJobHandler({ type: jobType, advance });
  return { ...pending, advance };
}

beforeAll(async () => {
  await client.exec(`CREATE TABLE bg_jobs (
    id text PRIMARY KEY, tenant_id text NOT NULL, user_id text, type text NOT NULL, ref_id text,
    status text NOT NULL DEFAULT 'queued', cursor text, error text, attempts integer NOT NULL DEFAULT 0,
    next_attempt_at bigint, lease_until bigint, created_at bigint NOT NULL, updated_at bigint NOT NULL, started_at bigint, finished_at bigint
  ); INSERT INTO bg_jobs (id, tenant_id, type, created_at, updated_at) VALUES ('existing', 'tenant-a', 'fixture', 1, 1);`);
  await client.exec(migration);
}, 30_000);
afterAll(async () => {
  await client.close();
});
beforeEach(() => {
  entry.db.mockReturnValue(database);
});
afterEach(async () => {
  vi.useRealTimers();
  await client.exec('DELETE FROM bg_jobs');
});

describe('generation storage and real PostgreSQL predicates (single embedded connection)', () => {
  it('preserves existing records and rejects negative, null and overflowing generations', async () => {
    expect((await row('existing')).lease_generation).toBe(0);
    for (const value of [-1, null, 2_147_483_648]) {
      await expect(
        client.query('UPDATE bg_jobs SET lease_generation=$1 WHERE id=$2', [value, 'existing']),
      ).rejects.toThrow();
    }
  });
  it('admits only one of two queued claim attempts', async () => {
    const h = handler();
    const id = await seed();
    const a = advanceJob(id);
    const b = advanceJob(id);
    await until(() => h.advance.mock.calls.length > 0);
    h.resolve({ done: true });
    await Promise.all([a, b]);
    expect(h.advance).toHaveBeenCalledTimes(1);
    expect(await row(id)).toMatchObject({ status: 'done', lease_generation: 1 });
  });
  it.each(['success', 'failure', 'progress'] as const)(
    'rejects old-owner %s after takeover',
    async (outcome) => {
      const old = handler();
      const id = await seed();
      const a = advanceJob(id);
      await until(() => old.advance.mock.calls.length === 1);
      await client.query('UPDATE bg_jobs SET lease_until=0 WHERE id=$1', [id]);
      const current = handler();
      const b = advanceJob(id);
      await until(() => current.advance.mock.calls.length === 1);
      if (outcome === 'failure') old.reject(new Error('old error'));
      else old.resolve({ done: outcome === 'success', cursor: { stale: true } });
      await a;
      expect(await row(id)).toMatchObject({
        status: 'running',
        lease_generation: 2,
        cursor: '{"initial":true}',
      });
      current.resolve({ done: true });
      await b;
      expect((await row(id)).status).toBe('done');
    },
  );
  it.each(['success', 'failure'] as const)(
    'preserves cancellation against late %s',
    async (outcome) => {
      const h = handler();
      const id = await seed();
      const run = advanceJob(id);
      await until(() => h.advance.mock.calls.length === 1);
      await cancelJobsByRef('ref-a');
      if (outcome === 'success') h.resolve({ done: true });
      else h.reject(new Error('late failure'));
      await run;
      expect(await row(id)).toMatchObject({
        status: 'cancelled',
        lease_generation: 2,
        lease_until: null,
      });
    },
  );
  it('rejects progress and completion when a tenant assignment changes', async () => {
    const h = handler();
    const id = await seed();
    const run = advanceJob(id);
    await until(() => h.advance.mock.calls.length === 1);
    await client.query('UPDATE bg_jobs SET tenant_id=$1 WHERE id=$2', ['tenant-b', id]);
    h.resolve({ done: false, cursor: 'wrong tenant' });
    await run;
    expect(await row(id)).toMatchObject({ status: 'running', cursor: '{"initial":true}' });
    expect(h.advance).toHaveBeenCalledTimes(1);
  });
  it('never admits a previously cancelled job', async () => {
    const h = handler();
    const id = await seed();
    await cancelJobsByRef('ref-a');
    await advanceJob(id);
    expect(h.advance).not.toHaveBeenCalled();
  });
});

describe('heartbeat lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
  });
  it('keeps a healthy pending step owned beyond the original lease and cleans up on completion', async () => {
    const h = handler();
    const id = await seed();
    const run = advanceJob(id);
    await until(() => h.advance.mock.calls.length === 1);
    for (let n = 0; n < 4; n++) {
      await vi.advanceTimersByTimeAsync(20_000);
      await row(id);
      await nextTurn();
    }
    expect(Number((await row(id)).lease_until)).toBeGreaterThan(Date.now());
    await advanceJob(id);
    expect(h.advance).toHaveBeenCalledTimes(1);
    h.resolve({ done: true });
    await run;
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stops waiting and removes its timer when cancellation revokes a stalled handler', async () => {
    const h = handler();
    const id = await seed();
    const run = advanceJob(id);
    await until(() => h.advance.mock.calls.length === 1);
    await cancelJobsByRef('ref-a');
    await vi.advanceTimersByTimeAsync(20_000);
    await run;
    expect(vi.getTimerCount()).toBe(0);
    h.reject(new Error('late ignored rejection'));
    await nextTurn();
    expect((await row(id)).status).toBe('cancelled');
  });
  it('stops admission and cleans up when heartbeat storage fails', async () => {
    const h = handler();
    const id = await seed();
    const run = advanceJob(id);
    await until(() => h.advance.mock.calls.length === 1);
    entry.db.mockImplementationOnce(() => {
      throw new Error('fixture storage unavailable');
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await run;
    expect(vi.getTimerCount()).toBe(0);
    h.resolve({ done: true });
    await nextTurn();
    expect((await row(id)).status).toBe('running');
    expect(h.advance).toHaveBeenCalledTimes(1);
  });
  it('does not resurrect an expired lease on heartbeat', async () => {
    const h = handler();
    const id = await seed();
    const run = advanceJob(id);
    await until(() => h.advance.mock.calls.length === 1);
    vi.setSystemTime(NOW + 90_000);
    await vi.advanceTimersByTimeAsync(20_000);
    await run;
    expect(Number((await row(id)).lease_until)).toBe(NOW + 60_000);
    expect(vi.getTimerCount()).toBe(0);
    const replacement = handler();
    const next = advanceJob(id);
    await until(() => replacement.advance.mock.calls.length === 1);
    replacement.resolve({ done: true });
    await next;
    h.resolve({ done: false, cursor: 'late' });
    await nextTurn();
    expect((await row(id)).lease_generation).toBe(2);
  });
  it('leaves booking transient failures resumable with cursor preserved and no heartbeat leak', async () => {
    const h = handler('booking_stock');
    const id = await seed('booking_stock');
    const run = advanceJob(id);
    await until(() => h.advance.mock.calls.length === 1);
    h.reject(new RetryableJobError());
    await run;
    expect(await row(id)).toMatchObject({
      status: 'running',
      lease_generation: 1,
      cursor: '{"initial":true}',
      attempts: 1,
    });
    expect(vi.getTimerCount()).toBe(0);
    await advanceJob(id);
    expect(h.advance).toHaveBeenCalledOnce(); // Current lease remains, no immediate retry.
    await client.query('UPDATE bg_jobs SET lease_until=0 WHERE id=$1', [id]);
    const replacement = handler('booking_stock');
    const resumed = advanceJob(id);
    await until(() => replacement.advance.mock.calls.length === 1);
    replacement.resolve({ done: true });
    await resumed;
    expect(await row(id)).toMatchObject({ status: 'done', lease_generation: 2, error: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not admit retry signals for other job types or let late retry diagnostics alter a new owner', async () => {
    const other = handler();
    const otherId = await seed();
    const run = advanceJob(otherId);
    await until(() => other.advance.mock.calls.length === 1);
    other.reject(new RetryableJobError());
    await run;
    expect((await row(otherId)).status).toBe('failed');
    const old = handler('booking_stock');
    const id = await seed('booking_stock');
    const oldRun = advanceJob(id);
    await until(() => old.advance.mock.calls.length === 1);
    await client.query('UPDATE bg_jobs SET lease_until=0 WHERE id=$1', [id]);
    const current = handler('booking_stock');
    const currentRun = advanceJob(id);
    await until(() => current.advance.mock.calls.length === 1);
    old.reject(new RetryableJobError());
    await oldRun;
    expect(await row(id)).toMatchObject({
      status: 'running',
      lease_generation: 2,
      attempts: 0,
      error: null,
    });
    current.resolve({ done: true });
    await currentRun;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up after handler failure and budget exhaustion', async () => {
    const h = handler();
    const id = await seed();
    const run = advanceJob(id);
    await until(() => h.advance.mock.calls.length === 1);
    h.reject(new Error('fixture failure'));
    await run;
    expect((await row(id)).status).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
    const next = handler();
    const id2 = await seed();
    const run2 = advanceJob(id2, 1);
    await until(() => next.advance.mock.calls.length === 1);
    vi.setSystemTime(NOW + 2);
    next.resolve({ done: false, cursor: { page: 1 } });
    await run2;
    expect((await row(id2)).cursor).toBe('{"page":1}');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('entitlement skips (spec 043)', () => {
  afterEach(() => {
    ent.enforced = false;
    ent.check.mockReset();
  });
  it('finishes an AI job of an org without the feature as skipped and never re-leases it', async () => {
    ent.enforced = true;
    ent.check.mockResolvedValue('not_in_plan');
    const advance = vi.fn();
    registerJobHandler({ type: 'ai-fixture', feature: 'ai.proactive', advance });
    const id = await seed('ai-fixture');
    expect(await runTick(5_000)).toEqual({ advanced: 0, skippedByEntitlement: 1 });
    expect(advance).not.toHaveBeenCalled();
    expect(ent.check).toHaveBeenCalledWith('tenant-a', 'ai.proactive', 'job:ai-fixture');
    const finished = (await row(id)) as Awaited<ReturnType<typeof row>> & { error: string };
    expect(finished.status).toBe('failed');
    expect(finished.error).toBe('skipped_by_entitlement');
    expect(await runTick(5_000)).toEqual({ advanced: 0 });
  });
  it('runs the AI job when the org has the feature, and a featureless job is never checked', async () => {
    ent.enforced = true;
    ent.check.mockResolvedValue(null);
    const ai = vi.fn(async () => ({ done: true }));
    const finance = vi.fn(async () => ({ done: true }));
    registerJobHandler({ type: 'ai-fixture', feature: 'ai.proactive', advance: ai });
    registerJobHandler({ type: 'finance-fixture', advance: finance });
    const aiId = await seed('ai-fixture');
    const financeId = await seed('finance-fixture');
    expect(await runTick(5_000)).toEqual({ advanced: 2 });
    expect((await row(aiId)).status).toBe('done');
    expect((await row(financeId)).status).toBe('done');
    expect(ent.check).toHaveBeenCalledTimes(1);
  });
  it('a plan lookup error neither runs nor finishes the job: it stays resumable', async () => {
    ent.enforced = true;
    ent.check.mockResolvedValue('lookup_error');
    const advance = vi.fn();
    registerJobHandler({ type: 'ai-fixture', feature: 'ai.proactive', advance });
    const id = await seed('ai-fixture');
    expect(await runTick(5_000)).toEqual({ advanced: 0 });
    expect(advance).not.toHaveBeenCalled();
    const after = (await row(id)) as Awaited<ReturnType<typeof row>> & { error: string | null };
    expect(after.status).not.toBe('failed');
    expect(after.error ?? null).toBeNull();
  });
});

describe('global tick admission', () => {
  it.each(['no handler', 'Pulse handlers'] as const)(
    'reaches a newer job behind 20 older ones it must not run (%s loaded)',
    async (loaded) => {
      const pulse = vi.fn(async () => ({ done: true }));
      const older = loaded === 'no handler' ? 'retired-fixture' : 'pulse_dispatch';
      if (loaded === 'Pulse handlers')
        registerJobHandler({ type: older, pulseRetry: true, advance: pulse });
      await client.query(
        `INSERT INTO bg_jobs (id, tenant_id, type, created_at, updated_at)
         SELECT 'older-' || n, 'tenant-a', $1, n, n FROM generate_series(1, 20) n`,
        [older],
      );
      registerJobHandler({ type, advance: async () => ({ done: true }) });
      const id = await seed();
      expect(await runTick(5_000)).toEqual({ advanced: 1 });
      expect((await row(id)).status).toBe('done');
      expect(pulse).not.toHaveBeenCalled();
      const left = await client.query(
        `SELECT id FROM bg_jobs WHERE type=$1 AND status='queued' AND lease_generation=0`,
        [older],
      );
      expect(left.rows).toHaveLength(20);
    },
  );
});

// Quiescing is deliberately irreversible within a worker process; keep this last.
it('drains late lease-lost callbacks and admitted progress while preserving new queued intent', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  const old = handler();
  const oldId = await seed();
  const oldRun = advanceJob(oldId);
  await until(() => old.advance.mock.calls.length === 1);
  await client.query('UPDATE bg_jobs SET lease_until=0 WHERE id=$1', [oldId]);
  await vi.advanceTimersByTimeAsync(20_000);
  await oldRun;
  const active = handler();
  const activeId = await seed();
  const activeRun = advanceJob(activeId);
  await until(() => active.advance.mock.calls.length === 1);
  quiesceJobs();
  const queuedId = await seed();
  await advanceJob(queuedId);
  expect((await row(queuedId)).status).toBe('queued');
  let drained = false;
  const drain = drainJobs().then(() => {
    drained = true;
  });
  active.resolve({ done: false, cursor: { final: true } });
  await activeRun;
  expect((await row(activeId)).cursor).toBe('{"final":true}');
  expect(active.advance).toHaveBeenCalledOnce();
  expect(drained).toBe(false); // Lease loss returned, but provider callback is still alive.
  old.resolve({ done: true });
  await drain;
  expect(drained).toBe(true);
  expect((await row(oldId)).status).toBe('running');
  expect((await row(queuedId)).lease_generation).toBe(0);
});
