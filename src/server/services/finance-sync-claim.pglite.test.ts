import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: null as any,
  pull: vi.fn(),
  count: undefined as undefined | (() => Promise<number>),
  afterSource: undefined as undefined | (() => Promise<void>),
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_ctx: unknown, run: (tx: unknown) => unknown) => h.db.transaction(run),
}));
vi.mock('./finance-secrets', () => ({ decryptCreds: () => ({ username: 'u', password: 'p' }) }));
vi.mock('./party.service', () => ({ reconcileParties: vi.fn() }));
vi.mock('./sales.service', () => ({ reconcileOrdersToInvoices: vi.fn() }));
// The page write is recorded in a table, so it rolls back with its transaction like invoices do.
vi.mock('./finance.service', async (original) => ({
  ...(await original<typeof import('./finance.service')>()),
  getSource: async (...args: Parameters<typeof import('./finance.service').getSource>) => {
    const { getSource } = await original<typeof import('./finance.service')>();
    const source = await getSource(...args);
    await h.afterSource?.();
    return source;
  },
  loadProductMap: async () => new Map(),
  bustFinanceCache: async () => {},
  upsertInvoicesBatch: (_ctx: unknown, [page]: string[], _map: unknown, tx?: unknown) =>
    (tx ? (tx as typeof h.db) : h.db).execute(sql`insert into written values (${page})`),
}));
vi.mock('$server/finance/connector', async (original) => ({
  ...(await original<typeof import('$server/finance/connector')>()),
  getConnector: () => ({ provider: 'sunat-sire', pullPages: h.pull, count: h.count }),
}));

import { sql } from 'drizzle-orm';
import { finSources, finSyncJobs } from '$server/db/pg-finance-schema';
import { advanceJob } from './finance-sync.service';
import { claimJobForAdvance } from './finance-sync-jobs.service';

const client = new PGlite();
const db = drizzle(client);
h.db = db;
const ORG = '00000000-0000-4000-8000-000000000001';
const JOB = '00000000-0000-4000-8000-000000000002';
const ctx = { db: db as never, tenantId: ORG };

function create(table: PgTable) {
  const { name, columns } = getTableConfig(table);
  const cols = columns.map((c) => `"${c.name}" ${c.getSQLType()}`);
  return client.exec(`drop table if exists "${name}"; create table "${name}" (${cols.join(',')})`);
}
const state = async () => {
  const [job] = await db.select().from(finSyncJobs);
  const [source] = await db.select().from(finSources);
  const written = await client.query<{ page: string }>('select page from written');
  return {
    status: job.status,
    cursor: job.pageCursor,
    processed: job.processed,
    error: job.error,
    source: source.lastStatus,
    written: written.rows.map((row) => row.page),
  };
};

beforeEach(async () => {
  h.pull.mockReset();
  h.count = undefined;
  h.afterSource = undefined;
  await create(finSources);
  await create(finSyncJobs);
  await client.exec('drop table if exists written; create table written (page text)');
  await db.insert(finSources).values({
    id: '00000000-0000-4000-8000-000000000003',
    orgId: ORG,
    provider: 'sunat-sire',
    enabled: true,
    secretRefs: { ciphertext: 'c', iv: 'i' },
  } as never);
  await db.insert(finSyncJobs).values({
    id: JOB,
    orgId: ORG,
    provider: 'sunat-sire',
    status: 'queued',
    processed: 0,
    cancelRequested: false,
    createdAt: new Date(),
  } as never);
});

/** The first worker stalls on its page past the stale limit; a second one takes the job over. */
async function takeover(second: { invoices: string[]; cursor: string | null }) {
  let release!: (page: unknown) => void;
  let fail!: (error: Error) => void;
  const stalled = new Promise((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  h.pull.mockImplementationOnce(async function* () {
    yield await stalled;
  });
  const first = advanceJob(ctx, JOB, { budgetMs: 60_000 });
  await vi.waitFor(() => expect(h.pull).toHaveBeenCalledTimes(1));
  await client.exec(`update fin_sync_jobs set heartbeat_at = now() - interval '6 minutes'`);
  h.pull.mockImplementationOnce(async function* () {
    yield second;
  });
  await advanceJob(ctx, JOB, { budgetMs: -1 });
  return { first, release, fail };
}

it.each([
  ['finished', null, 'succeeded', 'success'],
  ['still running', 'page-2', 'running', null],
] as const)(
  'a worker that lost its claim changes nothing when the newer run is %s',
  async (_name, cursor, status, source) => {
    for (const late of ['page', 'last page', 'failure'] as const) {
      await client.exec(`delete from written;
        update fin_sources set last_status = null;
        update fin_sync_jobs set status='queued', page_cursor=null, processed=0, error=null`);
      h.pull.mockClear();
      const { first, release, fail } = await takeover({ invoices: ['new'], cursor });
      const after = { status, cursor, processed: 1, error: null, source, written: ['new'] };
      expect(await state()).toEqual(after);
      if (late === 'failure') fail(new Error('late failure'));
      else release({ invoices: ['old'], cursor: late === 'page' ? 'old-2' : null });
      await first;
      expect(await state(), late).toEqual(after);
    }
  },
);

it('keeps page, progress and cursor together when a page cannot be written', async () => {
  h.pull.mockImplementationOnce(async function* () {
    yield { invoices: ['one'], cursor: 'page-2' };
    await client.exec('alter table written add constraint stop check (page = $$one$$)');
    yield { invoices: ['two'], cursor: null };
  });
  await advanceJob(ctx, JOB, { budgetMs: 60_000 });
  expect(await state()).toMatchObject({
    status: 'failed',
    cursor: 'page-2',
    processed: 1,
    source: 'failed',
    written: ['one'],
  });
});

it('stops before the next page when cancel was requested', async () => {
  h.pull.mockImplementationOnce(async function* () {
    yield { invoices: ['one'], cursor: 'page-2' };
    await client.exec('update fin_sync_jobs set cancel_requested = true');
    yield { invoices: ['two'], cursor: null };
  });
  await advanceJob(ctx, JOB, { budgetMs: 60_000 });
  expect(await state()).toMatchObject({ status: 'cancelled', source: null, written: ['one'] });
});

/** Another worker takes the job after the stale limit, and is still running. */
async function loseClaim() {
  await client.exec(`update fin_sync_jobs set heartbeat_at = now() - interval '6 minutes'`);
  expect(await claimJobForAdvance(ctx, JOB)).not.toBeNull();
}

it('keeps its claim when counting and the first page together outlast the stale limit', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  /** Moves the clock of this process and of the database. */
  const pass = async (minutes: number) => {
    vi.setSystemTime(Date.now() + minutes * 60_000);
    await client.exec(`create schema if not exists clock;
      create or replace function clock.now() returns timestamptz language sql
        as $$ select timestamptz '${new Date().toISOString()}' $$;
      set search_path = clock, pg_catalog, public`);
  };
  try {
    await pass(0);
    h.count = async () => {
      await pass(4);
      return 7;
    };
    let second: unknown;
    let total: unknown;
    h.pull.mockImplementationOnce(async function* () {
      await pass(2);
      [{ total }] = await db.select().from(finSyncJobs);
      second = await claimJobForAdvance(ctx, JOB);
      yield { invoices: ['one'], cursor: null };
    });
    await advanceJob(ctx, JOB, { budgetMs: 3_600_000 });
    expect({ second, total }).toEqual({ second: null, total: 7 });
    expect(await state()).toMatchObject({ status: 'succeeded', processed: 1, written: ['one'] });
  } finally {
    vi.useRealTimers();
    await client.exec('reset search_path; drop schema clock cascade');
  }
});

it('a worker that lost its claim while counting pulls no page and saves no total', async () => {
  h.count = async () => {
    await loseClaim();
    return 7;
  };
  await advanceJob(ctx, JOB, { budgetMs: 60_000 });
  expect(h.pull).not.toHaveBeenCalled();
  const [job] = await db.select().from(finSyncJobs);
  expect(job).toMatchObject({ status: 'running', total: null });
});

it('a worker that read the source as disabled does not end the job of a newer worker', async () => {
  await client.exec('update fin_sources set enabled = false');
  h.afterSource = loseClaim;
  await advanceJob(ctx, JOB, { budgetMs: 60_000 });
  expect(await state()).toMatchObject({ status: 'running', error: null, source: null });
});
