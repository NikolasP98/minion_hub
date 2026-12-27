import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';

const boundary = vi.hoisted(() => ({
  db: vi.fn(),
  interrupt: false,
  rejectStock: false,
  failEvent: false,
  refusePosting: false,
  stockDisabled: false,
}));
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: boundary.db,
  getOrgTransactionDb: (db: unknown) => db,
}));
vi.mock('./entitlements.service', () => ({
  isEnforced: () => false,
  orgFeatureCheck: async () => null,
  orgAllows: async () => true,
  skippedField: () => ({}),
}));
vi.mock('$server/events/emit', () => ({
  emitHubEvent: async (_tx: unknown, event: { type: string }) => {
    if (boundary.failEvent) throw new Error('fixture transaction interruption');
    if (boundary.interrupt && event.type === 'pos.ticket_submitted') boundary.rejectStock = true;
  },
}));
vi.mock('./stock.service', async (original) => {
  const actual = await original<typeof import('./stock.service')>();
  return {
    ...actual,
    lockStockWrite: (...args: Parameters<typeof actual.lockStockWrite>) => {
      if (boundary.rejectStock) throw new Error('fixture post-commit interruption');
      return actual.lockStockWrite(...args);
    },
    submitEntryInTx: (...args: Parameters<typeof actual.submitEntryInTx>) => {
      if (boundary.refusePosting)
        throw new actual.StockError('fixture posting refusal', 'negative_stock');
      return actual.submitEntryInTx(...args);
    },
  };
});
vi.mock('./stock-accruals.service', async (original) => {
  const actual = await original<typeof import('./stock-accruals.service')>();
  return {
    ...actual,
    accrueConsumption: (...args: Parameters<typeof actual.accrueConsumption>) => {
      if (boundary.interrupt) throw new Error('fixture post-commit interruption');
      return actual.accrueConsumption(...args);
    },
    releaseAccruals: (...args: Parameters<typeof actual.releaseAccruals>) => {
      if (boundary.interrupt) throw new Error('fixture post-commit interruption');
      return actual.releaseAccruals(...args);
    },
  };
});
vi.mock('./naming-series', () => ({ nextSerialId: async () => `FIXTURE-${randomUUID()}` }));
vi.mock('./modules.service', () => ({
  isModuleEnabled: async (_ctx: unknown, module: string) =>
    module !== 'stock' || !boundary.stockDisabled,
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  gatewayCallForOrg: vi.fn(() => {
    throw new Error('Providers are forbidden in this fixture');
  }),
}));

import {
  openCompletionNativeChild,
  type CompletionNativeChild,
} from './booking-completion.native-setup';
import { createBooking, patchBooking, setBookingStatus } from './scheduling-bookings.service';
import { createEntry, submitEntry, lockStockWrite } from './stock.service';
import { accrueConsumption, replaceOpenBookingReservationInTx } from './stock-accruals.service';
import {
  submitTicket,
  openShift,
  getPosSettings,
  postTicketStock,
  voidTicket,
} from './pos.service';
import {
  advanceJob,
  registerJobHandler,
  RetryableJobError,
  type BgJob,
  type JobExecution,
} from './bg-runtime';
import { advanceStockWork } from './stock-work-jobs.service';
import { previewCompletion, completeBooking } from './booking-completion.service';
import { withOrgCore } from '$server/db/with-org-core';
import { admitStockWorkInTx } from './stock-work-intents.service';
import { validateDisposableDatabaseUrl } from '../../../scripts/qc/disposable-postgres';
import { seedStockWorkReceipt } from '../../../scripts/qa/seed/stock';
import { ORG_BUSINESS, userId } from '../../../scripts/qa/seed/tenancy';
import { matrixUuid } from '../../../scripts/qa/seed/ids';
import type { RowRef } from '../../../scripts/qa/seed/db';

type Db = CoreCtx['db'];
const active = new AsyncLocalStorage<Db>();
let child: CompletionNativeChild | undefined;
let owner: postgres.Sql;
let fallback: Db;
const connections: postgres.Sql[] = [];
const childDatabase = process.env.MINION_QC_STOCK_CHILD_DATABASE;
const childJob = process.env.MINION_QC_STOCK_CHILD_JOB;
if (childDatabase && !/^minion_qc_faces_(completion|correction)_[a-f0-9]{32}$/.test(childDatabase))
  throw new Error('Invalid owned child fixture identity');

beforeAll(async () => {
  if (childDatabase) {
    const socket = process.env.BOOKING_COMPLETION_PG_SOCKET_DIR;
    if (socket) {
      owner = postgres({
        host: socket,
        database: childDatabase,
        username: 'minion_qc',
        max: 1,
        prepare: false,
      });
    } else {
      const url = validateDisposableDatabaseUrl(
        process.env.MINION_QC_DATABASE_URL,
        process.env.MINION_QC_DISPOSABLE,
      );
      url.pathname = `/${childDatabase}`;
      owner = postgres(url.href, { max: 1, prepare: false });
    }
    connections.push(owner);
  } else {
    child = await openCompletionNativeChild();
    owner = child.owner;
  }
  fallback = drizzle(owner) as unknown as Db;
  boundary.db.mockImplementation(() => active.getStore() ?? fallback);
});
afterAll(async () => {
  await Promise.all(connections.map((connection) => connection.end({ timeout: 5 })));
  await child?.close();
});
beforeEach(() => {
  boundary.interrupt = false;
  boundary.rejectStock = false;
  boundary.failEvent = false;
  boundary.refusePosting = false;
  boundary.stockDisabled = false;
  registerJobHandler({ type: 'booking_stock', advance: advanceStockWork });
});

function context(org: string, profile: string): CoreCtx {
  if (!child) throw new Error('Only the parent creates fixture worlds');
  const connection = child.connect();
  connections.push(connection);
  return { db: drizzle(connection) as unknown as Db, tenantId: org, profileId: profile };
}

async function world() {
  const org = randomUUID(),
    profile = randomUUID();
  await owner`insert into organizations(id,name) values (${org},'Stock recovery fixture')`;
  await owner`insert into auth.users(id,email) values (${profile},${profile + '@example.test'})`;
  await owner`insert into profiles(id,email) values (${profile},${profile + '@example.test'})`;
  await owner`insert into organization_members(organization_id,profile_id,role) values (${org},${profile},'owner')`;
  const one = async (query: Promise<{ id: string }[]>) => String((await query)[0]!.id);
  const wh = await one(
    owner`insert into stk_warehouses(org_id,name,is_default) values (${org},'Fixture warehouse',true) returning id`,
  );
  const item = await one(
    owner`insert into stk_items(org_id,code,name) values (${org},'FIXTURE','Fixture supply') returning id`,
  );
  const product = await one(
    owner`insert into fin_products(org_id,code,name,unit_price,kind) values (${org},'FIXTURE','Fixture service',1,'product') returning id`,
  );
  await owner`insert into stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${org},${product},${item},1)`;
  const eventType = await one(
    owner`insert into sched_event_types(org_id,slug,title,length,product_id) values (${org},${'fixture-' + randomUUID()},'Fixture service',15,${product}) returning id`,
  );
  const resource = await one(
    owner`insert into sched_resources(org_id,name) values (${org},'Fixture resource') returning id`,
  );
  await owner`insert into sched_event_type_resources(org_id,event_type_id,resource_id) values (${org},${eventType},${resource})`;
  const ctx = context(org, profile);
  const receipt = await createEntry(
    ctx,
    { type: 'receipt', lines: [{ itemId: item, qty: 20, rate: 1, toWarehouseId: wh }] },
    { id: profile, name: null },
  );
  await submitEntry(ctx, receipt.id, { id: profile, name: null });
  return { org, profile, wh, item, product, eventType, resource, ctx };
}

async function booking(w: Awaited<ReturnType<typeof world>>, uid = randomUUID()) {
  return createBooking(w.ctx, {
    eventTypeId: w.eventType,
    start: new Date('2030-01-07T15:00:00Z'),
    forceResourceId: w.resource,
    overrideConflicts: true,
    uid,
    attendeeName: 'Fixture',
  });
}
async function currentJob(org: string, sourceId: string) {
  const [intent] =
    await owner`select job_id from stock_work_intents where org_id=${org} and source_id=${sourceId}`;
  if (!intent) throw new Error('Expected durable intent');
  return String(intent.job_id);
}
async function recover(id: string, ctx?: CoreCtx) {
  boundary.interrupt = false;
  boundary.rejectStock = false;
  return active.run(ctx?.db ?? fallback, () => advanceJob(id));
}

describe.skipIf(Boolean(childDatabase))('prospective stock recovery', () => {
  it('committed booking intent recovers from a fresh process without a user retry', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w);
    const id = await currentJob(w.org, row.id);
    expect(
      await owner`select id from stk_accruals where org_id=${w.org} and source_id=${row.id}`,
    ).toHaveLength(0);
    const [database] = await owner`select current_database() as name`;
    const process = spawn(
      globalThis.process.execPath,
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        '--config',
        'vitest.stock-work.config.ts',
        '--testNamePattern',
        'owned recovery child',
      ],
      {
        env: {
          PATH: globalThis.process.env.PATH,
          NODE_ENV: 'test',
          BOOKING_COMPLETION_PG_SOCKET_DIR: globalThis.process.env.BOOKING_COMPLETION_PG_SOCKET_DIR,
          MINION_QC_DISPOSABLE: globalThis.process.env.MINION_QC_DISPOSABLE,
          MINION_QC_DATABASE_URL: globalThis.process.env.MINION_QC_DATABASE_URL,
          MINION_QC_STOCK_CHILD_DATABASE: String(database.name),
          MINION_QC_STOCK_CHILD_JOB: id,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 90_000,
        killSignal: 'SIGTERM',
      },
    );
    let diagnostic = '';
    const capture = (chunk: Buffer) => {
      diagnostic = (diagnostic + chunk.toString()).slice(-64_000);
    };
    process.stdout.on('data', capture);
    process.stderr.on('data', capture);
    const code = await new Promise<number | null>((resolve, reject) => {
      process.on('error', reject);
      process.on('close', resolve);
    });
    if (code !== 0) {
      const file = join(tmpdir(), `minion-stock-child-${id}.log`);
      writeFileSync(
        file,
        diagnostic.replace(
          /(?:https?|postgres(?:ql)?):\/\/[^\s"<>]+/g,
          '[fixture endpoint omitted]',
        ),
        { mode: 0o600 },
      );
      throw new Error(`Owned recovery child failed; diagnostic: ${file}`);
    }
    expect(code).toBe(0);
    expect(
      await owner`select qty from stk_accruals where org_id=${w.org} and source_id=${row.id}`,
    ).toHaveLength(1);
    await recover(id);
    expect(
      await owner`select qty from stk_accruals where org_id=${w.org} and source_id=${row.id}`,
    ).toHaveLength(1);
  }, 120_000);

  it('QA stock receipt seeds twice with native JSON object typing and no runnable job', async () => {
    const actor = userId('tenancy.user.owner');
    await owner`insert into organizations(id,name) values(${ORG_BUSINESS},'Native seed fixture') on conflict(id) do nothing`;
    await owner`insert into auth.users(id,email) values(${actor},'native-seed@example.test') on conflict(id) do nothing`;
    await owner`insert into profiles(id,email) values(${actor},'native-seed@example.test') on conflict(id) do nothing`;
    if (!child) throw new Error('Expected owned native fixture');
    // Drizzle customizes the owner's JSON serializers. The real QA seeder
    // uses a plain postgres client, so qualify both native modes separately.
    const unprepared = child.connect({ prepare: false });
    const prepared = child.connect({ prepare: true });
    connections.push(unprepared, prepared);
    for (const driver of [unprepared, prepared]) {
      expect(
        await driver`select jsonb_typeof(${driver.json(JSON.stringify({ kind: 'booking_release' }))}::jsonb) as type`,
      ).toEqual([{ type: 'string' }]);
      const constraints = await driver`select pg_get_constraintdef(oid) as definition
        from pg_constraint where conrelid='public.stock_work_intents'::regclass and contype='c'`;
      expect(
        constraints.some((row) => String(row.definition).includes('jsonb_typeof(payload)')),
      ).toBe(true);
      await expect(driver`insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload)
        values(${ORG_BUSINESS},'booking',${randomUUID()},${randomUUID()},'invalid-fixture',
          ${driver.json(JSON.stringify({ kind: 'booking_release' }))})`).rejects.toMatchObject({
        code: '23514',
      });
      if (driver === prepared) {
        // An inferred jsonb parameter encodes this string again in the QA
        // prepared-statement path, even with an explicit SQL cast.
        await expect(driver`insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload)
          values(${ORG_BUSINESS},'booking',${randomUUID()},${randomUUID()},'invalid-fixture',
            ${JSON.stringify({ kind: 'booking_release' })}::jsonb)`).rejects.toMatchObject({
          code: '23514',
        });
      }
      for (let pass = 0; pass < 2; pass++) {
        const registered = new Map<string, RowRef>();
        await seedStockWorkReceipt({
          sql: driver,
          now: new Date('2030-01-01T00:00:00Z'),
          register: (id, row) => {
            expect(registered.has(id)).toBe(false);
            registered.set(id, row);
          },
        });
        expect(registered.size).toBe(2);
        expect(
          await driver`select jsonb_typeof(payload) as type,payload->>'kind' as kind,state
        from stock_work_intents where org_id=${ORG_BUSINESS}`,
        ).toEqual([{ type: 'object', kind: 'booking_release', state: 'settled' }]);
        expect(await driver`select id,status from bg_jobs where tenant_id=${ORG_BUSINESS}`).toEqual(
          [{ id: matrixUuid('stock.work.job.done'), status: 'done' }],
        );
      }
    }
  });

  it('cancellation durably releases an existing reservation', async () => {
    const w = await world();
    const row = await booking(w);
    boundary.interrupt = true;
    await setBookingStatus(w.ctx, row.id, 'cancelled');
    const id = await currentJob(w.org, row.id);
    await recover(id);
    const rows =
      await owner`select status from stk_accruals where org_id=${w.org} and source_id=${row.id}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('released');
    await recover(id);
    expect(
      await owner`select status from stk_accruals where org_id=${w.org} and source_id=${row.id} and status='open'`,
    ).toHaveLength(0);
  });

  it('cancellation before creation recovery prevents the older job from reserving stock', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      original = await currentJob(w.org, row.id);
    await setBookingStatus(w.ctx, row.id, 'cancelled');
    const release = await currentJob(w.org, row.id);
    expect(release).not.toBe(original);
    await recover(original);
    await recover(release);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(0);
    expect(
      await owner`select status from sched_bookings where org_id=${w.org} and id=${row.id}`,
    ).toEqual([{ status: 'cancelled' }]);
  });

  it('operations accepted with stock disabled do not become work when stock is enabled later', async () => {
    const w = await world();
    await owner`insert into app_modules(org_id,module_id,enabled) values(${w.org},'stock',false)`;
    boundary.stockDisabled = true;
    await booking(w);
    await openShift(w.ctx, { openingFloat: {}, actor: { id: w.profile, name: null } });
    const settings = await getPosSettings(w.ctx);
    const result = await submitTicket(w.ctx, {
      ticketId: randomUUID(),
      paymentPolicyRevision: settings.paymentPolicyRevision,
      lines: [
        { kind: 'product', finProductId: w.product, description: 'Fixture', qty: 1, unitPrice: 1 },
      ],
      payments: [{ method: 'cash', amount: 1, tendered: 1 }],
      actor: { id: w.profile, name: null },
    });
    expect(result.stockWarning).toBeNull();
    await owner`update app_modules set enabled=true where org_id=${w.org} and module_id='stock'`;
    boundary.stockDisabled = false;
    expect(await owner`select id from sched_bookings where org_id=${w.org}`).toHaveLength(1);
    expect(await owner`select id from pos_payments where org_id=${w.org}`).toHaveLength(1);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(0);
    expect(await owner`select id from bg_jobs where tenant_id=${w.org}`).toHaveLength(0);
    expect(
      await owner`select source_id from stock_work_intents where org_id=${w.org}`,
    ).toHaveLength(0);
  });

  it('owning transaction failure commits neither booking nor intent nor job', async () => {
    const w = await world();
    boundary.failEvent = true;
    await expect(booking(w)).rejects.toThrow('fixture transaction interruption');
    expect(await owner`select id from sched_bookings where org_id=${w.org}`).toHaveLength(0);
    expect(
      await owner`select source_id from stock_work_intents where org_id=${w.org}`,
    ).toHaveLength(0);
    expect(await owner`select id from bg_jobs where tenant_id=${w.org}`).toHaveLength(0);
  });

  it('intent insertion failure rolls back booking and its already-enqueued job together', async () => {
    const w = await world();
    await owner.unsafe(`create function fixture_reject_stock_intent() returns trigger language plpgsql as $$
      begin raise exception 'fixture intent storage refusal'; end $$;
      create trigger fixture_reject_stock_intent before insert on stock_work_intents
      for each row execute function fixture_reject_stock_intent()`);
    try {
      await expect(booking(w)).rejects.toThrow();
      expect(await owner`select id from sched_bookings where org_id=${w.org}`).toHaveLength(0);
      expect(
        await owner`select source_id from stock_work_intents where org_id=${w.org}`,
      ).toHaveLength(0);
      expect(await owner`select id from bg_jobs where tenant_id=${w.org}`).toHaveLength(0);
    } finally {
      await owner.unsafe(
        'drop trigger fixture_reject_stock_intent on stock_work_intents; drop function fixture_reject_stock_intent()',
      );
    }
  });

  it('transient worker failure is reclaimed by a later tick without a user replay', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      id = await currentJob(w.org, row.id);
    boundary.rejectStock = true;
    await active.run(fallback, () => advanceJob(id));
    const [failedAttempt] = await owner`select status,attempts from bg_jobs where id=${id}`;
    expect(failedAttempt).toMatchObject({ status: 'running', attempts: 1 });
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(0);
    await owner`update bg_jobs set lease_until=0 where id=${id}`;
    await recover(id);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(1);
  });

  it('completion before recovery uses the frozen creation basis and cannot resurrect it', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      id = await currentJob(w.org, row.id);
    await owner`update stk_consumption set qty_per_unit=3 where org_id=${w.org} and fin_product_id=${w.product}`;
    const preview = await previewCompletion(w.ctx, row.id, { stockRows: true });
    expect(preview!.accruals).toMatchObject([{ itemId: w.item, qty: 1 }]);
    const result = await completeBooking(w.ctx, {
      bookingId: row.id,
      completionRevision: preview!.completionRevision,
      lines: null,
      actor: { id: w.profile, name: null },
    });
    expect(result!.entry?.status).toBe('submitted');
    await recover(id);
    const rows =
      await owner`select l.qty_delta from stk_ledger l join stk_entries e on e.id=l.entry_id
      where e.org_id=${w.org} and e.metadata->>'source'='booking' and e.metadata->>'sourceId'=${row.id}`;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.qty_delta)).toBe(-1);
    expect(
      await owner`select id from stk_accruals where org_id=${w.org} and status='open'`,
    ).toHaveLength(0);
  });

  it('explicit zero completion settles pending creation without a later reservation or issue', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      id = await currentJob(w.org, row.id);
    const preview = await previewCompletion(w.ctx, row.id, { stockRows: true });
    await completeBooking(w.ctx, {
      bookingId: row.id,
      completionRevision: preview!.completionRevision,
      lines: [],
      actor: { id: w.profile, name: null },
    });
    await recover(id);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(0);
    expect(
      await owner`select id from stk_entries where org_id=${w.org} and type='issue'`,
    ).toHaveLength(0);
  });

  it('tenant scope cannot read or admit another organization intent and restores the caller role', async () => {
    const a = await world(),
      b = await world();
    boundary.interrupt = true;
    const row = await booking(a);
    await withOrgCore(b.ctx, async (tx) => {
      expect(
        await tx.execute(sql`select source_id from stock_work_intents where org_id=${a.org}`),
      ).toHaveLength(0);
      await expect(
        admitStockWorkInTx(
          tx,
          a.ctx,
          { source: 'booking', sourceId: row.id },
          { kind: 'booking_release' },
        ),
      ).rejects.toThrow('Stock intent scope unavailable');
      const [scope] = await tx.execute<{
        role: string;
        org: string;
      }>(sql`select current_setting('role') as role,
        current_setting('app.current_org_id') as org`);
      expect(scope).toEqual({ role: 'app_ledger', org: b.org });
      await expect(
        tx.transaction((savepoint) =>
          savepoint.execute(sql`
        insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload)
        values(${a.org},'booking',${randomUUID()},${randomUUID()},'fixture-denied','{"kind":"booking_release"}'::jsonb)
      `),
        ),
      ).rejects.toThrow();
    });
    const [outside] = await b.ctx.db.execute<{ role: string }>(
      sql`select current_setting('role') as role`,
    );
    expect(outside.role).toBe('none');
    expect(await owner`select id from bg_jobs where tenant_id=${b.org}`).toHaveLength(0);
  });

  it('two workers and a repeated handled input produce one reservation', async () => {
    const w = await world();
    boundary.interrupt = true;
    const uid = randomUUID(),
      row = await booking(w, uid);
    const id = await currentJob(w.org, row.id);
    await Promise.all([
      recover(id, context(w.org, w.profile)),
      recover(id, context(w.org, w.profile)),
    ]);
    await booking(w, uid);
    expect(
      await owner`select id from bg_jobs where tenant_id=${w.org} and ref_id=${row.id}`,
    ).toHaveLength(1);
    expect(
      await owner`select id from stk_accruals where org_id=${w.org} and source_id=${row.id}`,
    ).toHaveLength(1);
  });

  it('a previously handled booking without prospective intent is replayed without new work', async () => {
    const w = await world(),
      uid = randomUUID();
    const row = await booking(w, uid),
      job = await currentJob(w.org, row.id);
    // Synthetic pre-rollout fixture: the original booking and reservation stay.
    await owner`delete from stock_work_intents where org_id=${w.org} and source_id=${row.id}`;
    await owner`delete from bg_jobs where id=${job}`;
    await booking(w, uid);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(1);
    expect(
      await owner`select source_id from stock_work_intents where org_id=${w.org}`,
    ).toHaveLength(0);
    expect(await owner`select id from bg_jobs where tenant_id=${w.org}`).toHaveLength(0);
  });

  it('a stale worker cannot publish after a newer lease completes', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      id = await currentJob(w.org, row.id);
    let release!: () => void, started!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    let first = true;
    registerJobHandler({
      type: 'booking_stock',
      advance: async (job: BgJob, execution: JobExecution) => {
        if (first) {
          first = false;
          started();
          await paused;
        }
        return advanceStockWork(job, execution);
      },
    });
    const old = recover(id, context(w.org, w.profile));
    try {
      await reached;
      await owner`update bg_jobs set lease_until=0 where id=${id}`;
      await recover(id, context(w.org, w.profile));
    } finally {
      release();
    }
    await old;
    expect(
      await owner`select id from stk_accruals where org_id=${w.org} and source_id=${row.id}`,
    ).toHaveLength(1);
    const [job] = await owner`select lease_generation,status from bg_jobs where id=${id}`;
    expect(job).toMatchObject({ lease_generation: 2, status: 'done' });
  });

  it('POS ticket and payment commit once and stock recovers without a customer retry', async () => {
    const w = await world();
    await openShift(w.ctx, { openingFloat: {}, actor: { id: w.profile, name: null } });
    const settings = await getPosSettings(w.ctx);
    const ticketId = randomUUID();
    const input = {
      ticketId,
      paymentPolicyRevision: settings.paymentPolicyRevision,
      lines: [
        {
          kind: 'product' as const,
          finProductId: w.product,
          description: 'Fixture',
          qty: 1,
          unitPrice: 1,
        },
      ],
      payments: [{ method: 'cash', amount: 1, tendered: 1 }],
      actor: { id: w.profile, name: null },
    };
    boundary.interrupt = true;
    const result = await submitTicket(w.ctx, input);
    expect(result.ticket.id).toBe(ticketId);
    const id = await currentJob(w.org, ticketId);
    await Promise.all([
      recover(id, context(w.org, w.profile)),
      recover(id, context(w.org, w.profile)),
    ]);
    await submitTicket(w.ctx, input);
    expect(
      await owner`select id from pos_tickets where org_id=${w.org} and id=${ticketId}`,
    ).toHaveLength(1);
    expect(
      await owner`select id from pos_payments where org_id=${w.org} and ticket_id=${ticketId}`,
    ).toHaveLength(1);
    const ledger = await owner`select l.id from stk_ledger l join stk_entries e on e.id=l.entry_id
      where e.org_id=${w.org} and e.metadata->>'source'='pos' and e.metadata->>'sourceId'=${ticketId}`;
    expect(ledger).toHaveLength(1);
  });

  it('failed combined PATCH retains primary state and creates no release intent', async () => {
    const w = await world(),
      row = await booking(w);
    const prior = await currentJob(w.org, row.id);
    await expect(
      patchBooking(w.ctx, row.id, { status: 'cancelled', crmContactId: randomUUID() }),
    ).rejects.toThrow();
    const [stored] =
      await owner`select status from sched_bookings where org_id=${w.org} and id=${row.id}`;
    expect(stored!.status).toBe(row.status);
    expect(await currentJob(w.org, row.id)).toBe(prior);
  });

  it('POS intent admission refusal rolls back ticket lines and payment acceptance together', async () => {
    const w = await world();
    await openShift(w.ctx, { openingFloat: {}, actor: { id: w.profile, name: null } });
    const settings = await getPosSettings(w.ctx),
      ticketId = randomUUID();
    await owner.unsafe(`create function fixture_reject_pos_intent() returns trigger language plpgsql as $$
      begin raise exception 'fixture intent storage refusal'; end $$;
      create trigger fixture_reject_pos_intent before insert on stock_work_intents
      for each row execute function fixture_reject_pos_intent()`);
    try {
      await expect(
        submitTicket(w.ctx, {
          ticketId,
          paymentPolicyRevision: settings.paymentPolicyRevision,
          lines: [
            {
              kind: 'product',
              finProductId: w.product,
              description: 'Fixture',
              qty: 1,
              unitPrice: 1,
            },
          ],
          payments: [{ method: 'cash', amount: 1, tendered: 1 }],
          actor: { id: w.profile, name: null },
        }),
      ).rejects.toThrow();
      expect(await owner`select id from pos_tickets where org_id=${w.org}`).toHaveLength(0);
      expect(await owner`select id from pos_payments where org_id=${w.org}`).toHaveLength(0);
      expect(await owner`select id from pos_ticket_lines where org_id=${w.org}`).toHaveLength(0);
      expect(await owner`select id from bg_jobs where tenant_id=${w.org}`).toHaveLength(0);
    } finally {
      await owner.unsafe(
        'drop trigger fixture_reject_pos_intent on stock_work_intents; drop function fixture_reject_pos_intent()',
      );
    }
  });

  it('a stock business warning retains its draft until an explicit retry', async () => {
    const w = await world();
    await openShift(w.ctx, { openingFloat: {}, actor: { id: w.profile, name: null } });
    const settings = await getPosSettings(w.ctx),
      ticketId = randomUUID();
    const input = {
      ticketId,
      paymentPolicyRevision: settings.paymentPolicyRevision,
      lines: [
        {
          kind: 'product' as const,
          finProductId: w.product,
          description: 'Fixture',
          qty: 1,
          unitPrice: 1,
        },
      ],
      payments: [{ method: 'cash', amount: 1, tendered: 1 }],
      actor: { id: w.profile, name: null },
    };
    boundary.refusePosting = true;
    const result = await submitTicket(w.ctx, input);
    expect(result.stockWarning).not.toBeNull();
    const id = await currentJob(w.org, ticketId);
    const receipt = await createEntry(
      w.ctx,
      { type: 'receipt', lines: [{ itemId: w.item, qty: 40, rate: 1, toWarehouseId: w.wh }] },
      input.actor,
    );
    await submitEntry(w.ctx, receipt.id, input.actor);
    await recover(id);
    const drafts =
      await owner`select status from stk_entries where org_id=${w.org} and type='issue'`;
    expect(drafts).toEqual([{ status: 'draft' }]);
    boundary.refusePosting = false;
    const retried = await submitTicket(w.ctx, input);
    expect(retried.stockWarning).toBeNull();
    expect(
      await owner`select status from stk_entries where org_id=${w.org} and type='issue'`,
    ).toEqual([{ status: 'submitted' }]);
  });

  it('reclaim after a committed effect and interrupted job receipt does not repeat stock', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      id = await currentJob(w.org, row.id);
    let interruptReceipt = true;
    registerJobHandler({
      type: 'booking_stock',
      advance: async (job, execution) => {
        const result = await advanceStockWork(job, execution);
        if (interruptReceipt) {
          interruptReceipt = false;
          throw new RetryableJobError();
        }
        return result;
      },
    });
    await recover(id);
    await owner`update bg_jobs set lease_until=0 where id=${id}`;
    await recover(id);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(1);
    expect(await owner`select status from bg_jobs where id=${id}`).toEqual([{ status: 'done' }]);
  });

  it('malformed persisted work fails closed without stock effects', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      id = await currentJob(w.org, row.id);
    await owner`update stock_work_intents set payload='{"kind":"unknown-fixture-kind"}'::jsonb where org_id=${w.org}`;
    await recover(id);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(0);
    expect(await owner`select state,error from stock_work_intents where org_id=${w.org}`).toEqual([
      { state: 'blocked', error: 'invalid_stock_intent' },
    ]);
  });

  it('the immediate post-commit path uses the frozen basis after a recipe edit', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      id = await currentJob(w.org, row.id);
    await owner`update stk_consumption set qty_per_unit=3 where org_id=${w.org} and fin_product_id=${w.product}`;
    boundary.interrupt = false;
    await accrueConsumption(w.ctx, {
      source: 'booking',
      sourceId: row.id,
      finProductId: w.product,
      expectedBookingEventTypeId: w.eventType,
    });
    await recover(id);
    const rows =
      await owner`select qty from stk_accruals where org_id=${w.org} and source_id=${row.id}`;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.qty)).toBe(1);
  });

  it('an authorized empty reservation adjustment supersedes delayed creation', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w),
      id = await currentJob(w.org, row.id);
    await withOrgCore(w.ctx, async (tx) => {
      const guard = await lockStockWrite(tx, w.ctx);
      await tx.execute(
        sql`select id from sched_bookings where org_id=${w.org} and id=${row.id} for update`,
      );
      await replaceOpenBookingReservationInTx(tx, w.ctx, guard, row.id, []);
    });
    await recover(id);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(0);
    expect(await owner`select state from stock_work_intents where org_id=${w.org}`).toEqual([
      { state: 'superseded' },
    ]);
  });
});

/** "Charge anyway" (owner decision 24 Dec 2026): what is on the shelf leaves, the rest stays flagged. */
describe.skipIf(Boolean(childDatabase))('sale short of stock', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const actorOf = (w: World) => ({ id: w.profile, name: null });
  async function receive(w: World, qty: number, itemId = w.item) {
    const receipt = await createEntry(
      w.ctx,
      { type: 'receipt', lines: [{ itemId, qty, rate: 1, toWarehouseId: w.wh }] },
      actorOf(w),
    );
    await submitEntry(w.ctx, receipt.id, actorOf(w));
  }
  /** A till whose shelf holds exactly `qty` of the fixture supply. */
  async function till(qty: number) {
    const w = await world();
    const out = await createEntry(
      w.ctx,
      { type: 'issue', lines: [{ itemId: w.item, qty: 20 - qty, fromWarehouseId: w.wh }] },
      actorOf(w),
    );
    await submitEntry(w.ctx, out.id, actorOf(w));
    await openShift(w.ctx, { openingFloat: {}, actor: actorOf(w) });
    return w;
  }
  async function cart(w: World, lines: { product?: string; qty: number }[], force = true) {
    const total = lines.reduce((sum, line) => sum + line.qty, 0);
    return {
      ticketId: randomUUID(),
      paymentPolicyRevision: (await getPosSettings(w.ctx)).paymentPolicyRevision,
      lines: lines.map((line) => ({
        kind: 'product' as const,
        finProductId: line.product ?? w.product,
        description: 'Fixture',
        qty: line.qty,
        unitPrice: 1,
      })),
      payments: [{ method: 'cash', amount: total, tendered: total }],
      actor: actorOf(w),
      allowNegativeStock: force,
    };
  }
  const onHand = async (w: World) =>
    Number(
      (await owner`select qty from stk_bins where org_id=${w.org} and item_id=${w.item}`)[0]!.qty,
    );
  /** Every ledger row this sale ever wrote: quantity and value. */
  const moved = async (w: World, ticketId: string) =>
    (
      await owner`select l.qty_delta, l.value_delta from stk_ledger l join stk_entries e on e.id=l.entry_id
        where e.org_id=${w.org} and e.metadata->>'sourceId'=${ticketId} order by l.posted_at, l.qty_delta`
    ).map((row) => [Number(row.qty_delta), Number(row.value_delta)]);
  const flag = async (ticketId: string) =>
    (await owner`select stock_warning from pos_tickets where id=${ticketId}`)[0]!.stock_warning;

  it('takes the 2 on the shelf, flags 1 missing, and no repeat deducts again or drops the flag', async () => {
    const w = await till(2);
    const input = await cart(w, [{ qty: 3 }]);
    const sold = await submitTicket(w.ctx, input);
    const short = {
      code: 'negative_stock',
      items: [{ itemId: w.item, requested: 3, available: 2, deducted: 2 }],
    };
    expect(sold.stockWarning).toMatchObject(short);
    expect(sold.stockWarning?.entryId).toBeTruthy();
    expect(await onHand(w)).toBe(0);
    // Cost follows what left: 2 units at 1.
    expect(await moved(w, input.ticketId)).toEqual([[-2, -2]]);

    await receive(w, 5);
    const posted = await postTicketStock(w.ctx, input.ticketId, input.actor);
    expect(posted.stockWarning).toMatchObject(short);
    expect((await submitTicket(w.ctx, input)).stockWarning).toMatchObject(short);
    await recover(await currentJob(w.org, input.ticketId));
    expect(await flag(input.ticketId)).toMatchObject(short);
    expect(await onHand(w)).toBe(5);

    await voidTicket(w.ctx, input.ticketId, input.actor);
    expect(await onHand(w)).toBe(7);
    expect(await moved(w, input.ticketId)).toEqual([
      [-2, -2],
      [2, 2],
    ]);
    expect(await flag(input.ticketId)).toBeNull();
  });

  it('takes nothing when none is available, and only a person posts it after restocking', async () => {
    const w = await till(0);
    const input = await cart(w, [{ qty: 3 }]);
    const sold = await submitTicket(w.ctx, input);
    expect(sold.stockWarning?.items).toMatchObject([{ requested: 3, available: 0, deducted: 0 }]);
    expect(sold.stockWarning?.entryId).toBeUndefined();
    expect(await moved(w, input.ticketId)).toEqual([]);

    await receive(w, 5);
    await recover(await currentJob(w.org, input.ticketId));
    expect(await onHand(w)).toBe(5);
    expect(await flag(input.ticketId)).toMatchObject({ code: 'negative_stock' });
    expect(await postTicketStock(w.ctx, input.ticketId, input.actor)).toMatchObject({
      stockWarning: null,
    });
    expect(await onHand(w)).toBe(2);
  });

  it('shares one available amount between lines, recipes and components, with fractions', async () => {
    const w = await till(1.75);
    // 10 consumption units per stock unit; the fixture product uses 5 of them (0.5).
    await owner`update stk_items set units_per_stock_uom=10 where id=${w.item}`;
    await owner`update stk_consumption set qty_per_unit=5 where org_id=${w.org} and item_id=${w.item}`;
    // A kit whose component is one whole stock unit of the same supply.
    const [kit] =
      await owner`insert into stk_items(org_id,code,name,is_stock_item) values (${w.org},'KIT','Fixture kit',false) returning id`;
    await owner`insert into stk_item_components(org_id,parent_item_id,child_item_id,qty) values (${w.org},${kit!.id},${w.item},10)`;
    const [product] =
      await owner`insert into fin_products(org_id,code,name,unit_price,kind) values (${w.org},'KIT','Fixture kit',1,'product') returning id`;
    await owner`insert into stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${w.org},${product!.id},${kit!.id},1)`;
    // 1 + 1 (two lines of 0.5 × 2) — each half fits in 1.75, the sum does not.
    const lines = [{ qty: 1 }, { qty: 1 }, { product: String(product!.id), qty: 1 }];

    await expect(submitTicket(w.ctx, await cart(w, lines, false))).rejects.toMatchObject({
      code: 'insufficient_stock',
      items: [{ requested: 2, available: 1.75 }],
    });
    const input = await cart(w, lines);
    const sold = await submitTicket(w.ctx, input);
    expect(sold.stockWarning?.items).toMatchObject([
      { requested: 2, available: 1.75, deducted: 1.75 },
    ]);
    expect((await moved(w, input.ticketId)).map(([qty]) => qty)).toEqual([-1.75]);
    expect(await onHand(w)).toBe(0);
  });

  it('gives a sale that went short after its check the same partial deduction, once', async () => {
    const w = await till(4);
    const late = await cart(w, [{ qty: 3 }], false);
    boundary.interrupt = true;
    await submitTicket(w.ctx, late);
    boundary.interrupt = false;
    boundary.rejectStock = false;
    expect((await submitTicket(w.ctx, await cart(w, [{ qty: 3 }], false))).stockWarning).toBeNull();
    expect(await onHand(w)).toBe(1);

    const id = await currentJob(w.org, late.ticketId);
    await Promise.all([
      recover(id, context(w.org, w.profile)),
      postTicketStock(context(w.org, w.profile), late.ticketId, late.actor),
    ]);
    expect(await onHand(w)).toBe(0);
    expect(await moved(w, late.ticketId)).toEqual([[-1, -1]]);
    expect(await flag(late.ticketId)).toMatchObject({
      items: [{ requested: 3, available: 1, deducted: 1 }],
    });
  });
});

if (childDatabase) {
  it('owned recovery child', async () => {
    if (!childJob) throw new Error('Missing owned fixture job');
    expect(await recover(childJob)).toBe(true);
  });
}
