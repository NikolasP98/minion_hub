import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { type CoreTx, withOrgCore } from '$server/db/with-org-core';
import { stockServer } from '$server/modules/stock.server';
import { syntheticStockDeploymentPin } from '../test-utils/stock-cost-deployment-test-pin';
import { advanceJob } from './bg-runtime';
import './stock-work-jobs.service';
import {
  completeBooking,
  previewCompletion,
  undoBookingCompletion,
} from './booking-completion.service';
import {
  applyBookingServiceCorrection,
  previewBookingServiceCorrection,
} from './booking-service-correction.service';
import { createBooking } from './scheduling-bookings.service';
import { accrueConsumption } from './stock-accruals.service';
import { costReaderProtocol, requiredCostReaders } from './stock-cost-activation.contract';
import { activateStockCostRestatement } from './stock-cost-activation.service';
import type { DraftScope } from './stock-cost-restatement-draft.logic';
import {
  captureReviewedStockCostSource,
  stageStockCostRestatementDraft,
} from './stock-cost-restatement-draft.service';
import {
  openCorrectionNativeChild,
  type CorrectionNativeChild,
} from './stock-corrections.native-setup';
import { createEntry, submitEntry } from './stock.service';

vi.mock('@minion-stack/cache', () => ({
  cached: (_key: unknown, _opts: unknown, fn: () => unknown) => fn(),
  keys: { hub: () => 'cost-rules-fixture' },
  tags: { tenantDomain: () => [] },
  invalidateTags: async () => undefined,
}));

// The queued job opens its own connection; point it at the fixture.
const boundary = vi.hoisted(() => ({ db: vi.fn() }));
vi.mock('$server/db/pg-client', async (original) => ({
  ...(await original<typeof import('$server/db/pg-client')>()),
  getCoreDb: boundary.db,
}));

/** The owner's rules R1 to R4 (minion-meta spec 2026-12-07-hub-historical-stock-cost-restatement):
 *  real booking flows, real writers and an active correction, on synthetic data only. */
let child: CorrectionNativeChild;
let owner: postgres.Sql;
const clients: postgres.Sql[] = [];
const connect = () => {
  const client = postgres(child.url.href, { max: 1, prepare: false, onnotice: () => undefined });
  clients.push(client);
  return client;
};

beforeAll(async () => {
  child = await openCorrectionNativeChild();
  owner = child.owner;
  boundary.db.mockReturnValue(drizzle(connect()));
}, 240_000);
afterAll(async () => {
  await Promise.all(clients.map((c) => c.end({ timeout: 5 })));
  await child?.close();
});

const proof = 'a'.repeat(64);
const one = async (query: Promise<{ id?: string }[]>) => String((await query)[0]!.id);

/** Item A: 5 units received at 10, to be corrected to 20. Service A uses one, service B one of item B. */
async function world() {
  const org = randomUUID();
  const boss = randomUUID();
  await owner`insert into organizations(id,name) values (${org},'Cost rules fixture')`;
  await owner`insert into auth.users(id,email) values (${boss},${boss + '@example.test'})`;
  await owner`insert into profiles(id,email) values (${boss},${boss + '@example.test'})`;
  await owner`insert into organization_members(organization_id,profile_id,role) values (${org},${boss},'owner')`;
  await owner`insert into fin_settings(org_id,timezone) values (${org},'America/Lima')`;
  const wh = await one(
    owner`insert into stk_warehouses(org_id,name,is_default) values (${org},'Main',true) returning id`,
  );
  const party = await one(
    owner`insert into parties(org_id,name) values (${org},'Synthetic customer') returning id`,
  );
  const resource = await one(
    owner`insert into sched_resources(org_id,name) values (${org},'Room') returning id`,
  );
  const ctx: CoreCtx = {
    db: drizzle(connect()) as unknown as CoreCtx['db'],
    tenantId: org,
    profileId: boss,
  };
  const actor = { id: boss, name: 'Fixture owner' };
  const service = async (code: string) => {
    const item = await one(
      owner`insert into stk_items(org_id,code,name) values (${org},${code},${code}) returning id`,
    );
    const product = await one(
      owner`insert into fin_products(org_id,code,name,unit_price,kind) values (${org},${code},${'Service ' + code},900,'service') returning id`,
    );
    await owner`insert into stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${org},${product},${item},1)`;
    const type = await one(
      owner`insert into sched_event_types(org_id,slug,title,length,product_id) values (${org},${code.toLowerCase()},${'Service ' + code},15,${product}) returning id`,
    );
    await owner`insert into sched_event_type_resources(org_id,event_type_id,resource_id) values (${org},${type},${resource})`;
    const entry = await createEntry(
      ctx,
      { type: 'receipt', lines: [{ itemId: item, qty: 5, rate: 10, toWarehouseId: wh }] },
      actor,
    );
    await submitEntry(ctx, entry.id, actor);
    return { item, product, type, receipt: entry.id };
  };
  const [A, B] = [await service('A'), await service('B')];
  const file = randomUUID();
  await owner`insert into files(id,tenant_id,uploaded_by,b2_file_key,file_name,content_type,size_bytes)
    values (${file},${org},${boss},${`${org}/attachments/${file}/synthetic.pdf`},'synthetic.pdf','application/pdf',20)`;
  await owner`insert into attachment_links(org_id,object_type,object_id,file_id) values (${org},'stk_entry',${A.receipt},${file})`;
  const line = await one(owner`select id from stk_entry_lines where entry_id=${A.receipt}`);
  const scope: DraftScope[] = [
    {
      itemId: A.item,
      receiptId: A.receipt,
      receiptLineId: line,
      fileId: file,
      fileSha256: proof,
      approvedRate: '20',
    },
  ];
  return { org, boss, ctx, actor, wh, party, resource, A, B, scope };
}
type World = Awaited<ReturnType<typeof world>>;

/** An accepted visit of service A that ended 45 minutes ago, with its stock reserved. */
async function visit(w: World) {
  const id = await one(
    owner`insert into sched_bookings(org_id,uid,event_type_id,product_id,resource_id,party_id,start_time,end_time,status,title)
      values (${w.org},${randomUUID()},${w.A.type},${w.A.product},${w.resource},${w.party},now()-interval '1 hour',now()-interval '45 minutes','accepted','Service A') returning id`,
  );
  await accrueConsumption(w.ctx, {
    source: 'booking',
    sourceId: id,
    finProductId: w.A.product,
  });
  return id;
}

/** The dialog's own steps. More than the 5 in stock leaves a draft issue behind. */
async function complete(w: World, bookingId: string, qty = 1) {
  const shown = await previewCompletion(w.ctx, bookingId, { stockRows: true });
  const done = await completeBooking(w.ctx, {
    bookingId,
    completionRevision: shown!.completionRevision,
    lines: [{ itemId: w.A.item, qty, qtyConsumption: qty }],
    actor: w.actor,
  });
  expect(Boolean(done!.stockWarning)).toBe(qty > 5);
  return done!.entry!.id;
}
const undo = (w: World, bookingId: string) =>
  undoBookingCompletion(w.ctx, { bookingId, actor: w.actor });

/** A submitted sale charging the visit: undoing it then releases the reservation for good. */
async function charge(w: World, bookingId: string) {
  const shift = await one(
    owner`insert into pos_shifts(org_id,status,opened_by) values (${w.org},'open',${w.boss}) returning id`,
  );
  const ticket = await one(
    owner`insert into pos_tickets(org_id,human_id,shift_id,subtotal,total,created_by) values (${w.org},'POS-1',${shift},900,900,${w.boss}) returning id`,
  );
  await owner`insert into pos_ticket_lines(org_id,ticket_id,kind,fin_product_id,booking_id,description,qty,unit_price,total)
    values (${w.org},${ticket},'service',${w.A.product},${bookingId},'Service A',1,900,900)`;
}

const capture = (w: World) => captureReviewedStockCostSource(w.ctx, w.scope);
async function stage(w: World, source: Awaited<ReturnType<typeof capture>>) {
  const draft = await stageStockCostRestatementDraft(
    w.ctx,
    {
      operationKey: randomUUID(),
      sourceHash: source.source_hash,
      policyHash: source.policyHash,
      reviewHash: proof,
      reviewRef: 'native fixture',
      reason: 'Synthetic supplier rate',
      scope: w.scope,
      changes: source.expectedOperationalReplay.changes,
    },
    w.actor,
  );
  const coverage = {
    protocol: costReaderProtocol,
    releaseRef: 'b'.repeat(40),
    readers: [...requiredCostReaders].sort().map((id) => ({ id, proofSha256: proof })),
  };
  const digest = createHash('sha256').update(JSON.stringify(coverage)).digest('hex');
  return () =>
    activateStockCostRestatement(
      w.ctx,
      {
        draftId: draft.draftId,
        operationKey: randomUUID(),
        reviewedDraftSha256: proof,
        reviewedPayloadSha256: draft.payloadSha256,
        reviewedSourceSha256: source.source_hash,
        reviewedPolicySha256: source.policyHash,
        reviewedCoverageSha256: digest,
        coverage,
      },
      w.actor,
      syntheticStockDeploymentPin(coverage.releaseRef, digest),
    );
}
const correct = async (w: World) => (await stage(w, await capture(w)))();

const ledger = async (entryId: string) =>
  (
    await owner`select qty_delta::float8 as qty,value_delta::float8 as posted from stk_ledger where entry_id=${entryId} order by id`
  ).map((r) => [Number(r.qty), Number(r.posted)]);
const bin = async (w: World, item = w.A.item) => {
  const [row] =
    await owner`select qty::float8 as qty,valuation_rate::float8 as rate from stk_bins where org_id=${w.org} and item_id=${item}`;
  return [Number(row!.qty), Number(row!.rate)];
};
const accruals = async (w: World, bookingId: string) =>
  (
    await owner`select item_id,status,realized_entry_id from stk_accruals where org_id=${w.org} and source_id=${bookingId}`
  ).map((r) => [r.item_id, r.status, r.realized_entry_id]);
const entryStatus = async (id: string) =>
  String((await owner`select status from stk_entries where id=${id}`)[0]!.status);

/** SQLSTATE of a refused write, or null: Drizzle keeps the driver error on the cause chain. */
async function refusal(work: Promise<unknown>) {
  try {
    await work;
    return null;
  } catch (error) {
    for (let e: unknown = error, i = 0; e instanceof Error && i < 5; e = e.cause, i += 1)
      if ('code' in e && typeof e.code === 'string') return e.code;
    throw error;
  }
}
/** One statement by the current stock writer: app role, organization and projection marker. */
const asWriter = (w: World, statement: ReturnType<typeof sql>) =>
  refusal(
    withOrgCore(w.ctx, async (tx: CoreTx) => {
      await tx.execute(sql`select set_config('app.stk_cost_projection_v3',${w.org},true)`);
      await tx.execute(statement);
    }),
  );

describe('R1: undone bookings', () => {
  it('counts an undone visit as zero, and still does when a visit is completed again', async () => {
    const w = await world();
    const charged = await visit(w);
    const undoneIssue = await complete(w, charged);
    await charge(w, charged);
    expect(await undo(w, charged)).toMatchObject({ outcome: 'tray', stock: 'returned' });
    expect(await accruals(w, charged)).toEqual([[w.A.item, 'released', undoneIssue]]);
    // Undoing a charged visit queues a release: finish that work before the capture.
    await expect(capture(w)).rejects.toMatchObject({ code: 'unfinished_stock_work' });
    const [queued] =
      await owner`select job_id from stock_work_intents where org_id=${w.org} and source_id=${charged}`;
    await advanceJob(String(queued!.job_id));
    const repeated = await visit(w);
    const firstIssue = await complete(w, repeated);
    expect(await undo(w, repeated)).toMatchObject({ outcome: 'slot', stock: 'returned' });
    const secondIssue = await complete(w, repeated);
    expect(await accruals(w, repeated)).toEqual([[w.A.item, 'realized', secondIssue]]);

    const active = await correct(w);
    expect(active.state).toBe('activated');
    for (const id of [undoneIssue, firstIssue])
      expect(await ledger(id)).toEqual([
        [-1, -10],
        [1, 10],
      ]);
    const restated = await withOrgCore(w.ctx, (tx) =>
      tx.execute<{ entry_id: string; value: number }>(sql`
        select entry_id,sum(value_delta)::float8 as value from stk_cost_ledger_v1
        where org_id=${w.org} and item_id=${w.A.item}::uuid group by entry_id`),
    );
    const value = (id: string) => restated.find((r) => r.entry_id === id)?.value;
    expect([undoneIssue, firstIssue, secondIssue].map(value)).toEqual([0, 0, -20]);
    expect(await bin(w)).toEqual([4, 20]);
  });

  it('refuses the capture when the released visit points at an issue that still counts', async () => {
    const w = await world();
    const booking = await visit(w);
    await complete(w, booking);
    await owner`update stk_accruals set status='released',released_at=now() where org_id=${w.org} and source_id=${booking}`;
    await expect(capture(w)).rejects.toMatchObject({
      code: 'unsupported_history',
      reason: 'released_no_cancelled_issue',
    });
  });
});

describe('R2: cancelling after an activation', () => {
  it('undoes a completion that left a draft, and one that issued stock', async () => {
    const w = await world();
    const short = await visit(w);
    const draft = await complete(w, short, 8);
    await correct(w);
    expect(await undo(w, short)).toMatchObject({ outcome: 'slot', stock: 'none' });
    expect(await entryStatus(draft)).toBe('cancelled');
    expect(await ledger(draft)).toEqual([]);
    expect(await bin(w)).toEqual([5, 20]);

    const issued = await visit(w);
    const issue = await complete(w, issued);
    expect(await bin(w)).toEqual([4, 20]);
    expect(await undo(w, issued)).toMatchObject({ outcome: 'slot', stock: 'returned' });
    expect(await ledger(issue)).toEqual([
      [-1, -20],
      [1, 20],
    ]);
    expect(await bin(w)).toEqual([5, 20]);
  });

  it('corrects a booked service whose completion left a draft, and one that issued stock', async () => {
    const w = await world();
    const visits = [await visit(w), await visit(w)];
    const issue = await complete(w, visits[1]!);
    const draft = await complete(w, visits[0]!, 8);
    await correct(w);
    for (const booking of visits) {
      const selection = { mode: 'in_place', toProductId: w.B.product };
      const shown = await previewBookingServiceCorrection(w.ctx, booking, selection);
      await applyBookingServiceCorrection(
        w.ctx,
        booking,
        {
          selection,
          reason: 'Wrong booked service',
          operationKey: randomUUID(),
          previewHash: shown.previewHash,
        },
        w.actor,
      );
    }
    expect([await entryStatus(draft), await entryStatus(issue)]).toEqual([
      'cancelled',
      'cancelled',
    ]);
    expect(await ledger(draft)).toEqual([]);
    // The reversal returns the effective value of the restated issue, not the posted one.
    expect(await ledger(issue)).toEqual([
      [-1, -10],
      [1, 20],
    ]);
    expect(await bin(w)).toEqual([5, 20]);
    expect(await bin(w, w.B.item)).toEqual([3, 10]);
  });

  it('keeps every other change of a restated entry blocked', async () => {
    const w = await world();
    const draftWith = async (type: 'receipt' | 'issue') =>
      (
        await createEntry(
          w.ctx,
          {
            type,
            lines: [
              {
                itemId: w.A.item,
                qty: 1,
                ...(type === 'receipt'
                  ? { rate: 10, toWarehouseId: w.wh }
                  : { fromWarehouseId: w.wh }),
              },
            ],
          },
          w.actor,
        )
      ).id;
    const issue = await draftWith('issue');
    await submitEntry(w.ctx, issue, w.actor);
    const [plain, relabelled, moved] = [
      await draftWith('issue'),
      await draftWith('issue'),
      await draftWith('issue'),
    ];
    await correct(w);
    const set = (id: string, change: ReturnType<typeof sql>) =>
      asWriter(w, sql`update stk_entries set ${change} where id=${id}::uuid`);

    // Outside the current writer, and with any other field.
    expect(await refusal(owner`update stk_entries set status='cancelled' where id=${plain}`)).toBe(
      '55000',
    );
    for (const change of [
      sql`status='cancelled',note='other'`,
      sql`status='cancelled',type='receipt'`,
      sql`status='cancelled',posted_at=now()`,
      sql`status='cancelled',party_id=${w.party}::uuid`,
      sql`status='cancelled',metadata='{"source":"booking"}'::jsonb`,
      sql`status='void'`,
    ])
      expect(await set(relabelled, change)).toBe('55000');
    // A draft that already moved stock is not a draft anyone may cancel.
    await asWriter(
      w,
      sql`insert into stk_ledger(org_id,item_id,warehouse_id,entry_id,qty_delta,qty_after,valuation_rate,value_delta)
        values (${w.org},${w.A.item}::uuid,${w.wh}::uuid,${moved}::uuid,-1,3,20,-20)`,
    );
    expect(await ledger(moved)).toHaveLength(1);
    expect(await set(moved, sql`status='cancelled'`)).toBe('55000');

    expect(await set(plain, sql`status='cancelled',updated_at=now()`)).toBeNull();
    for (const back of ['draft', 'submitted'])
      expect(await set(plain, sql`status=${back}`)).toBe('55000');
    // Posted entries keep the first design's rules, and so do their lines.
    expect(await set(issue, sql`status='draft'`)).toBe('55000');
    expect(await set(issue, sql`status='cancelled',note='other'`)).toBe('55000');
    for (const change of [`qty=2`, `rate=1`, `item_id='${w.B.item}'`])
      expect(
        await refusal(
          owner.unsafe(`update stk_entry_lines set ${change} where entry_id='${issue}'`),
        ),
      ).toBe('55000');
  });
});

describe('R3: queued stock work', () => {
  const intent = (w: World, state: string) =>
    owner`insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload,state,error)
      values (${w.org},'booking',${randomUUID()},${randomUUID()},'fixture',${owner.json({ kind: 'booking_release' })},${state},${state === 'blocked' ? 'negative_stock' : null})`;
  const setState = (w: World, state: string) =>
    owner`update stock_work_intents set state=${state} where org_id=${w.org}`;

  it('refuses capture, staging and activation while work is unfinished, per organization', async () => {
    const w = await world();
    const elsewhere = await world();
    await intent(elsewhere, 'pending');
    const source = await capture(w);
    const activate = await stage(w, source);
    await intent(w, 'pending');
    for (const state of ['pending', 'blocked']) {
      await setState(w, state);
      const refused = { code: 'unfinished_stock_work' };
      await expect(capture(w)).rejects.toMatchObject(refused);
      await expect(stage(w, source)).rejects.toMatchObject(refused);
      await expect(activate()).rejects.toMatchObject(refused);
    }
    expect(await owner`select 1 from stk_cost_activations where org_id=${w.org}`).toHaveLength(0);
    for (const state of ['superseded', 'settled']) {
      await setState(w, state);
      expect((await capture(w)).source_hash).toBe(source.source_hash);
    }
    expect((await activate()).state).toBe('activated');
  });

  const book = (w: World, db: CoreCtx['db']) =>
    createBooking(
      { ...w.ctx, db },
      {
        eventTypeId: w.A.type,
        start: new Date('2030-01-07T15:00:00Z'),
        forceResourceId: w.resource,
        overrideConflicts: true,
        attendeeName: 'Fixture',
      },
    );
  async function until(probe: () => Promise<{ length: number }>) {
    for (let i = 0; i < 400; i += 1) {
      if ((await probe()).length) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the expected database state never appeared');
  }

  it('a booking made during an activation waits for it and queues its estimate at the new rate', async () => {
    const w = await world();
    const activate = await stage(w, await capture(w));
    // Hold the activation open after its checks and before its commit.
    await owner.unsafe(`create function public.fixture_slow_activation() returns trigger language plpgsql as
      $$ begin perform pg_sleep(3); return new; end $$;
      create trigger fixture_slow_activation before insert on public.stk_cost_activations
      for each row when (new.org_id='${w.org}') execute function public.fixture_slow_activation()`);
    try {
      const activation = activate();
      await until(
        () => owner`select 1 from pg_stat_activity where wait_event='PgSleep'
        and datname=current_database()`,
      );
      // A writer that does not wait is refused and can retry.
      expect(await refusal(intent(w, 'pending'))).toBe('55P03');
      let committed = false;
      const activated = activation.then((r) => {
        committed = true;
        return r;
      });
      const booking = book(w, drizzle(connect()) as unknown as CoreCtx['db']).then((row) => ({
        row,
        afterCommit: committed,
      }));
      await until(
        () => owner`select 1 from pg_locks where locktype='advisory' and not granted
        and mode='ShareLock'`,
      );
      expect(await owner`select 1 from stock_work_intents where org_id=${w.org}`).toHaveLength(0);
      expect((await activated).state).toBe('activated');
      const { row, afterCommit } = await booking;
      expect(afterCommit).toBe(true);
      const [queued] =
        await owner`select payload->'rows'->0->>'estUnitCost' as rate from stock_work_intents where org_id=${w.org} and source_id=${row.id}`;
      expect(Number(queued!.rate)).toBe(20);
    } finally {
      await owner.unsafe(`drop trigger fixture_slow_activation on public.stk_cost_activations;
        drop function public.fixture_slow_activation()`);
    }
  });

  it('an activation cannot pass a booking that is queued but not committed yet', async () => {
    const w = await world();
    const activate = await stage(w, await capture(w));
    let queued!: () => void, commit!: () => void;
    const isQueued = new Promise<void>((r) => (queued = r));
    const mayCommit = new Promise<void>((r) => (commit = r));
    const booking = connect().begin(async (tx) => {
      await tx`insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload)
        values (${w.org},'booking',${randomUUID()},${randomUUID()},'fixture',${tx.json({ kind: 'booking_release' })})`;
      queued();
      await mayCommit;
    });
    await isQueued;
    expect(await refusal(activate())).toBe('55P03'); // waits one second, then gives up
    commit();
    await booking;
    await expect(activate()).rejects.toMatchObject({ code: 'unfinished_stock_work' });
  });
});

it('R4: the stock.items dataset keeps its as-posted value after an activation', async () => {
  const w = await world();
  const dataset = stockServer.datasets!.find((d) => d.id === 'stock.items')!;
  const valuation = dataset.columns.find((c) => c.name === 'valuation')!.expr!;
  const read = () =>
    withOrgCore(w.ctx, (tx) =>
      tx.execute<{ code: string; valuation: number }>(
        sql`${sql.raw(`select t.code,(${valuation})::float8 as valuation from ${dataset.from} where ${dataset.orgColumn}=`)}${w.org} order by t.code`,
      ),
    );
  const before = [...(await read())];
  expect(before).toEqual([
    { code: 'A', valuation: 50 },
    { code: 'B', valuation: 50 },
  ]);
  await correct(w);
  expect(await bin(w)).toEqual([5, 20]);
  expect([...(await read())]).toEqual(before);
});
