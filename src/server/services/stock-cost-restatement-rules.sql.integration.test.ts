import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { type CoreTx, withOrgCore } from '$server/db/with-org-core';
import { stockServer } from '$server/modules/stock.server';
import { syntheticStockDeploymentPin } from '../test-utils/stock-cost-deployment-test-pin';
import { installStockCostTestWriter } from '../test-utils/stock-cost-test-writer';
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
import { getPosSettings, submitTicket, voidTicket } from './pos.service';
import { createBooking } from './scheduling-bookings.service';
import * as accrualModule from './stock-accruals.service';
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
import { EPS } from './stock.logic';
import { cancelEntry, createEntry, getBins, itemOnHandInfo, submitEntry } from './stock.service';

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
let writersBefore: { grantee: string }[];
const clients: postgres.Sql[] = [];
const connect = () => {
  const client = postgres(child.url.href, { max: 1, prepare: false, onnotice: () => undefined });
  clients.push(client);
  return client;
};

beforeAll(async () => {
  child = await openCorrectionNativeChild();
  owner = child.owner;
  // As migrated, before the test-only writer exists.
  writersBefore = await owner`
    select t.relname||':'||a.grantee::regrole::text||':'||a.privilege_type as grantee
    from pg_class t cross join lateral aclexplode(t.relacl) a
    where t.relname in ('stk_cost_restatement_drafts','stk_cost_activations','stk_cost_active_items','stk_cost_value_overlays')
      and a.grantee<>t.relowner and a.privilege_type<>'SELECT'`;
  boundary.db.mockReturnValue(drizzle(connect()));
}, 240_000);
/** Everything that corrects a cost needs the test-only writer; the first test proves the refusal without it. */
let writerInstalled = false;
async function withWriter() {
  if (!writerInstalled) await installStockCostTestWriter(owner);
  writerInstalled = true;
}
afterAll(async () => {
  await Promise.all(clients.map((c) => c.end({ timeout: 5 })));
  await child?.close();
});

const proof = 'a'.repeat(64);
const one = async (query: Promise<{ id?: string }[]>) => String((await query)[0]!.id);

/** Item A: 5 units received at 10, to be corrected to 20. Service A uses one, service B one of item B. */
async function world(received = 5) {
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
      { type: 'receipt', lines: [{ itemId: item, qty: received, rate: 10, toWarehouseId: wh }] },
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
  await accrualModule.accrueConsumption(w.ctx, {
    source: 'booking',
    sourceId: id,
    finProductId: w.A.product,
  });
  return id;
}

/** The dialog's own steps. More than the 5 in stock takes the 5 and flags the rest. */
async function complete(w: World, bookingId: string, qty = 1, short = qty > 5) {
  const shown = await previewCompletion(w.ctx, bookingId, { stockRows: true });
  const done = await completeBooking(w.ctx, {
    bookingId,
    completionRevision: shown!.completionRevision,
    lines: [{ itemId: w.A.item, qty, qtyConsumption: qty }],
    actor: w.actor,
  });
  expect(Boolean(done!.stockWarning)).toBe(short);
  return done!.entry!.id;
}
/** A completed visit whose short issue stayed a draft, as completions left it before 27 Dec 2026. */
async function olderShortVisit(w: World) {
  const booking = await visit(w);
  await owner`update sched_bookings set status='completed' where id=${booking}`;
  const metadata = { source: 'booking', sourceId: booking, finProductId: w.A.product };
  const lines = [{ itemId: w.A.item, qty: 8, fromWarehouseId: w.wh }];
  const draft = await createEntry(w.ctx, { type: 'issue', lines, metadata }, w.actor);
  return { booking, draft: draft.id };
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
  await withWriter();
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

const move = async (w: World, type: 'receipt' | 'issue' | 'transfer', line: object) => {
  const entry = await createEntry(w.ctx, { type, lines: [line] } as never, w.actor);
  await submitEntry(w.ctx, entry.id, w.actor);
  return entry.id;
};
const receive = (w: World, qty: number, rate: number, toWarehouseId = w.wh) =>
  move(w, 'receipt', { itemId: w.A.item, qty, rate, toWarehouseId });
const secondWarehouse = (w: World) =>
  one(owner`insert into stk_warehouses(org_id,name) values (${w.org},'Second') returning id`);

it('activation is not included: the application role can read the journals and write none of them', async () => {
  const w = await world();
  expect(writerInstalled).toBe(false);
  expect(writersBefore).toEqual([]);
  const id = randomUUID();
  const as = (statement: ReturnType<typeof sql>) =>
    refusal(withOrgCore(w.ctx, (tx: CoreTx) => tx.execute(statement)));
  for (const table of ['restatement_drafts', 'activations', 'active_items', 'value_overlays']) {
    const name = sql.raw(`public.stk_cost_${table}`);
    expect(await as(sql`select 1 from ${name}`)).toBeNull();
    expect(await as(sql`insert into ${name}(org_id) values (${w.org})`)).toBe('42501');
    expect(await as(sql`update ${name} set org_id=org_id`)).toBe('42501');
    expect(await as(sql`delete from ${name} where org_id=${id}`)).toBe('42501');
  }
  const source = await capture(w);
  const draft = {
    operationKey: id,
    sourceHash: source.source_hash,
    policyHash: source.policyHash,
    reviewHash: proof,
    reviewRef: 'native fixture',
    reason: 'Synthetic supplier rate',
    scope: w.scope,
    changes: source.expectedOperationalReplay.changes,
  };
  expect(await refusal(stageStockCostRestatementDraft(w.ctx, draft, w.actor))).toBe('42501');
});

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

  it('follows two visits of one item through repeated undo and redo and a warehouse move', async () => {
    const w = await world();
    const [first, second] = [await visit(w), await visit(w)];
    const firstOld = await complete(w, first);
    const secondLive = await complete(w, second);
    await undo(w, first);
    const moved = await move(w, 'transfer', {
      itemId: w.A.item,
      qty: 2,
      fromWarehouseId: w.wh,
      toWarehouseId: await secondWarehouse(w),
    });
    const firstAgain = await complete(w, first);
    await undo(w, first);
    const firstLive = await complete(w, first);
    expect((await correct(w)).state).toBe('activated');
    const rows = await withOrgCore(w.ctx, (tx) =>
      tx.execute<{ entry_id: string; value: number }>(sql`
        select entry_id,sum(value_delta)::float8 as value from stk_cost_ledger_v1
        where org_id=${w.org} and item_id=${w.A.item}::uuid group by entry_id`),
    );
    const value = new Map(rows.map((r) => [r.entry_id, r.value]));
    expect([firstOld, firstAgain, secondLive, firstLive, moved].map((id) => value.get(id))).toEqual(
      [0, 0, -20, -20, 0],
    );
  });

  it('ignores a cancelled draft that never moved or skipped stock', async () => {
    const w = await world();
    const { booking, draft } = await olderShortVisit(w);
    await undo(w, booking);
    expect(await entryStatus(draft)).toBe('cancelled');
    const { basis } = await capture(w);
    expect(basis.entries.map((e) => e.id)).not.toContain(draft);
  });

  it('compares what a completed visit recorded with what its issue took', async () => {
    const w = await world();
    const booking = await visit(w);
    await complete(w, booking);
    const reason = async (change: string) => {
      await owner.unsafe(`update stk_accruals set ${change} where org_id='${w.org}'`);
      return capture(w).then(
        () => null,
        (e: { reason?: string }) => e.reason,
      );
    };
    expect(await reason('realized_qty=2')).toBe('realized_quantity_mismatch');
    expect(await reason('realized_qty=1,realized_value=11')).toBe('realized_value_mismatch');
    expect(await reason('realized_value=null')).toBe('realized_fields_incomplete');
    expect(await reason('realized_value=10')).toBeNull();
  });
});

describe('estimates keep the cost they froze', () => {
  /** A booking whose own reservation step failed, so the queued job writes it later. */
  async function deferred(w: World) {
    const inline = vi
      .spyOn(accrualModule, 'accrueConsumption')
      .mockRejectedValueOnce(new Error('synthetic interruption'));
    const booking = await createBooking(w.ctx, {
      eventTypeId: w.A.type,
      start: new Date('2030-01-07T15:00:00Z'),
      forceResourceId: w.resource,
      overrideConflicts: true,
      attendeeName: 'Synthetic deferred booking',
    }).finally(() => inline.mockRestore());
    const [queued] =
      await owner`select job_id from stock_work_intents where org_id=${w.org} and source_id=${booking.id}`;
    return { booking: booking.id, job: String(queued!.job_id) };
  }
  const overlay = async (w: World, booking: string) => {
    const { expectedOperationalReplay } = await capture(w);
    const id = await one(owner`select id from stk_accruals where source_id=${booking}`);
    return expectedOperationalReplay.changes.find((c) => c.kind === 'accrual' && c.key === id)
      ?.after;
  };
  const forget = (w: World) =>
    owner`update stk_accruals set ledger_position=null where org_id=${w.org}`;

  it('uses the movement a delayed booking read, and refuses an older row only when the rate is unclear', async () => {
    const w = await world();
    const { booking, job } = await deferred(w);
    await receive(w, 5, 10);
    await advanceJob(job);
    const [row] =
      await owner`select ledger_position,(select min(id) from stk_ledger where item_id=${w.A.item}) as first
        from stk_accruals where source_id=${booking}`;
    expect(row!.ledger_position).toBe(row!.first);
    expect(await overlay(w, booking)).toEqual(['20', '20', null]);
    // Without the position, both receipts could be behind the estimate: 20, or 15 after the second.
    await forget(w);
    await expect(capture(w)).rejects.toMatchObject({ reason: 'estimate_rate_ambiguous' });
    await owner`update stk_accruals set ledger_position=0 where org_id=${w.org}`;
    await expect(capture(w)).rejects.toMatchObject({ reason: 'estimate_position_mismatch' });
    await owner`update stk_accruals set ledger_position=null,est_unit_cost=11,est_value=11 where org_id=${w.org}`;
    await expect(capture(w)).rejects.toMatchObject({ reason: 'estimate_rate_not_found' });
  });

  it('accepts an older row when every possible movement leads to the same rate', async () => {
    const w = await world();
    const booking = await visit(w);
    const other = await visit(w);
    await complete(w, other);
    await undo(w, other);
    await forget(w);
    expect(await overlay(w, booking)).toEqual(['20', '20', null]);
  });

  it.each([['a position'], [9007199254740993], ['9223372036854775808'], [null]])(
    'saves the estimate of a booking whose queued position is unusable: %j',
    async (position) => {
      const w = await world();
      const { booking, job } = await deferred(w);
      await owner`update stock_work_intents
        set payload=jsonb_set(payload,'{rows,0,ledgerPosition}',${JSON.stringify(position)}::text::jsonb)
        where org_id=${w.org} and source_id=${booking}`;
      await advanceJob(job);
      expect(
        await owner`select est_unit_cost::float8 as cost,ledger_position from stk_accruals where source_id=${booking}`,
      ).toEqual([{ cost: 10, ledger_position: null }]);
      expect(
        await owner`select state,error from stock_work_intents where source_id=${booking}`,
      ).toEqual([{ state: 'settled', error: null }]);
    },
  );

  it('never returns the position with a reservation', async () => {
    const w = await world();
    await visit(w);
    const [row] = await accrualModule.listAccruals(w.ctx, {});
    expect(row).toMatchObject({ itemId: w.A.item });
    expect(JSON.stringify(row)).not.toMatch(/position/i);
  });
});

describe('R2: cancelling after an activation', () => {
  it('undoes a completion that left a draft, and one that issued stock', async () => {
    const w = await world();
    const { booking: short, draft } = await olderShortVisit(w);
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
    const { booking: short, draft } = await olderShortVisit(w);
    const visits = [short, await visit(w)];
    const issue = await complete(w, visits[1]!);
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

  it('does not wait for a service that completed short, and its undo returns what left', async () => {
    const w = await world();
    const short = await visit(w);
    await owner`insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload,state)
      values (${w.org},'booking',${short},${randomUUID()},'fixture',${owner.json({ kind: 'booking_accrue' })},'pending')`;
    const issue = await complete(w, short, 8);
    expect(await entryStatus(issue)).toBe('submitted');
    expect((await bin(w))[0]).toBe(0);
    await correct(w);
    expect(await undo(w, short)).toMatchObject({ outcome: 'slot', stock: 'returned' });
    expect((await bin(w))[0]).toBe(5);
  });

  it('a short service after an activation takes what the exact balance holds', async () => {
    const w = await world();
    const out = await createEntry(
      w.ctx,
      {
        type: 'issue',
        lines: [{ itemId: w.A.item, qty: 3.00000000005, fromWarehouseId: w.wh }],
      },
      w.actor,
    );
    await submitEntry(w.ctx, out.id, w.actor);
    await correct(w);
    const short = await visit(w);
    // Within the float tolerance, which an exact balance does not have.
    const issue = await complete(w, short, 2, true);
    expect(await entryStatus(issue)).toBe('submitted');
    expect((await ledger(issue)).map(([qty]) => qty)).toEqual([-1.9999]);
    expect((await bin(w))[0]).toBeGreaterThanOrEqual(0);
  });

  it('a balance of ordinary decimals posts, returns and moves as requested', async () => {
    const lineQty = async (id: string) =>
      Number((await owner`select qty from stk_entry_lines where entry_id=${id}`)[0]!.qty);
    const issue = (w: World, qty: number) =>
      move(w, 'issue', { itemId: w.A.item, qty, fromWarehouseId: w.wh });
    const w = await world(0.3);
    await issue(w, 0.1);
    const last = await issue(w, 0.2);
    expect(await lineQty(last)).toBe(0.2);
    expect((await ledger(last)).map(([qty]) => qty)).toEqual([-0.2]);
    await cancelEntry(w.ctx, last, w.actor);
    await expect(cancelEntry(w.ctx, last, w.actor)).rejects.toMatchObject({
      code: 'not_submitted',
    });
    expect((await bin(w))[0]).toBeCloseTo(0.2, 9);

    const other = await world(0.3);
    await issue(other, 0.1);
    const moved = await move(other, 'transfer', {
      itemId: other.A.item,
      qty: 0.2,
      fromWarehouseId: other.wh,
      toWarehouseId: await secondWarehouse(other),
    });
    const legs = await ledger(moved);
    expect(legs.map(([qty]) => qty).sort()).toEqual([-0.2, 0.2]);
    expect(legs[0]![1]! + legs[1]![1]!).toBe(0);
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

  it('protects a posted line through the entry it leaves and the entry it joins', async () => {
    const w = await world();
    const line = { itemId: w.A.item, qty: 1, fromWarehouseId: w.wh };
    const posted = await move(w, 'issue', line);
    const draft = async () =>
      (await createEntry(w.ctx, { type: 'issue', lines: [line] }, w.actor)).id;
    const [from, to] = [await draft(), await draft()];
    await correct(w);
    const relink = (source: string, target: string) =>
      asWriter(
        w,
        sql`update stk_entry_lines set entry_id=${target}::uuid,line_no=9 where entry_id=${source}::uuid`,
      );
    expect(await relink(posted, to)).toBe('55000');
    expect(await relink(from, posted)).toBe('55000');
    expect(await asWriter(w, sql`delete from stk_entry_lines where entry_id=${posted}::uuid`)).toBe(
      '55000',
    );
    expect(
      await asWriter(
        w,
        sql`insert into stk_entry_lines(org_id,entry_id,item_id,qty,from_warehouse_id,line_no)
          values (${w.org},${posted}::uuid,${w.A.item}::uuid,1,${w.wh}::uuid,9)`,
      ),
    ).toBe('55000');
    expect(await relink(from, to)).toBeNull();
    // Deleting a draft still removes its lines with it.
    expect(await asWriter(w, sql`delete from stk_entries where id=${to}::uuid`)).toBeNull();
  });

  it('refuses to judge an entry when its guard cannot see every row', async () => {
    const w = await world();
    const posted = await move(w, 'issue', { itemId: w.A.item, qty: 1, fromWarehouseId: w.wh });
    await correct(w);
    // An owner that may read the tables but gets the rows filtered would see "no correction".
    await expect(
      owner.begin(async (tx) => {
        await tx.unsafe(`create role cost_guard_filtered nologin nosuperuser nobypassrls;
          grant usage, create on schema public to cost_guard_filtered;
          grant select on all tables in schema public to cost_guard_filtered;
          alter function public.stk_cost_comparison_parent_writer_v3() owner to cost_guard_filtered`);
        await tx`update stk_entries set note='changed' where id=${posted}`;
      }),
    ).rejects.toMatchObject({
      code: '55000',
      message: 'stock comparison guard requires unfiltered source visibility',
    });
  });

  it('locks nothing for an organization without a correction while a sale posts stock', async () => {
    const [plain, corrected] = [await world(), await world()];
    const drafts = new Map<World, string>();
    for (const w of [plain, corrected])
      drafts.set(
        w,
        (
          await createEntry(
            w.ctx,
            { type: 'issue', lines: [{ itemId: w.A.item, qty: 1, fromWarehouseId: w.wh }] },
            w.actor,
          )
        ).id,
      );
    await correct(corrected);
    for (const [w, expected] of [
      [plain, null],
      [corrected, '55P03'],
    ] as const)
      await connect().begin(async (sale) => {
        await sale`select pg_advisory_xact_lock(hashtextextended('minion:stock-write:v1:'||${w.org}::text,0))`;
        const id = drafts.get(w)!;
        expect(await refusal(owner`update stk_entry_lines set qty=2 where entry_id=${id}`)).toBe(
          expected,
        );
        expect(await refusal(owner`update stk_entries set note='x' where id=${id}`)).toBe(expected);
      });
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

  /** The freeze a correction holds until it commits. */
  async function whileCorrecting(w: World, work: () => Promise<void>) {
    await connect().begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended('minion:stock-cost-source:v1:'||${w.org}::text,0))`;
      await work();
    });
  }

  it('refuses unfinished work that moves in from another organization', async () => {
    const [w, elsewhere] = [await world(), await world()];
    const arrive = (state: string) =>
      refusal(
        owner`update stock_work_intents set org_id=${w.org},state=${state} where org_id=${elsewhere.org}`,
      );
    await intent(elsewhere, 'pending');
    await whileCorrecting(w, async () => {
      expect(await arrive('pending')).toBe('55P03');
      expect(await arrive('blocked')).toBe('55P03');
      expect(await arrive('settled')).toBeNull();
    });
    // Also in the direction out of the organization that is being corrected.
    await setState(w, 'pending');
    await whileCorrecting(w, async () => {
      expect(
        await refusal(
          owner`update stock_work_intents set org_id=${elsewhere.org} where org_id=${w.org}`,
        ),
      ).toBe('55P03');
    });
  });

  it('a booking and a sale that wait 5 s for a correction are refused with a clear code, and work when sent again', async () => {
    const w = await world();
    const product = await one(
      owner`insert into fin_products(org_id,code,name,unit_price,kind) values (${w.org},'P','Product',50,'product') returning id`,
    );
    await owner`update stk_items set fin_product_id=${product} where id=${w.B.item}`;
    await owner`insert into pos_shifts(org_id,status,opened_by) values (${w.org},'open',${w.boss})`;
    const { paymentPolicyRevision } = await getPosSettings(w.ctx);
    const ticketId = randomUUID();
    const db = () => drizzle(connect()) as unknown as CoreCtx['db'];
    const sell = () =>
      submitTicket(
        { ...w.ctx, db: db() },
        {
          ticketId,
          paymentPolicyRevision,
          payments: [{ method: 'cash', amount: 50, tendered: 50 }],
          lines: [
            {
              kind: 'product',
              finProductId: product,
              description: 'Product',
              qty: 1,
              unitPrice: 50,
            },
          ],
          actor: w.actor,
        },
      );
    const stored = async () =>
      (
        await owner`select (select count(*)::int from sched_bookings where org_id=${w.org}) as bookings,
          (select count(*)::int from pos_tickets where org_id=${w.org}) as sales,
          (select count(*)::int from stock_work_intents where org_id=${w.org}) as work`
      )[0];
    await whileCorrecting(w, async () => {
      const started = Date.now();
      const results = await Promise.allSettled([book(w, db()), sell()]);
      expect(Date.now() - started).toBeGreaterThan(4_900);
      for (const result of results)
        expect(result).toMatchObject({ status: 'rejected', reason: { code: 'stock_busy' } });
    });
    expect(await stored()).toEqual({ bookings: 0, sales: 0, work: 0 });
    await book(w, db());
    expect((await sell()).stockWarning).toBeNull();
    expect(await stored()).toEqual({ bookings: 1, sales: 1, work: 2 });
  });

  it('a voided sale whose stock work is blocked still blocks the capture', async () => {
    const w = await world();
    await charge(w, await visit(w));
    const ticket = await one(owner`select id from pos_tickets where org_id=${w.org}`);
    await voidTicket(w.ctx, ticket, w.actor, { refund: 'none' });
    // Such a row is left from before a void closed it.
    await owner`insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload,state,error)
      values (${w.org},'pos',${ticket},${randomUUID()},'fixture',${owner.json({ kind: 'pos_post', actorId: w.boss })},'blocked','negative_stock')`;
    await expect(capture(w)).rejects.toMatchObject({ code: 'unfinished_stock_work' });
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

describe('one posted value', () => {
  /** What the stock dashboard, the items list and the gateway dataset show for item A. */
  async function shown(w: World) {
    const bins = (await getBins(w.ctx, { itemId: w.A.item })).map((b) => ({
      main: b.warehouseId === w.wh,
      qty: Number(b.qty),
      rate: Number(Number(b.valuationRate).toFixed(9)),
      fields: Object.keys(b),
    }));
    const dataset = stockServer.datasets!.find((d) => d.id === 'stock.items')!;
    const [gateway] = await withOrgCore(w.ctx, (tx) =>
      tx.execute<{ value: number }>(
        sql`${sql.raw(`select bins.valuation::float8 as value from ${dataset.from} where t.code='A' and ${dataset.orgColumn}=`)}${w.org}`,
      ),
    );
    const value = (await itemOnHandInfo(w.ctx, w.wh)).get(w.A.item)!.value;
    const dashboard = bins.reduce((sum, b) => sum + b.qty * b.rate, 0);
    expect(value).toBeCloseTo(dashboard, 6);
    expect(gateway!.value).toBeCloseTo(dashboard, 6);
    return bins.sort((a, b) => Number(b.main) - Number(a.main));
  }

  it('an organization that was corrected shows what one that was not corrected shows, movement by movement', async () => {
    const pair = [await world(), await world()] as const;
    const each = async <T>(step: (w: World) => Promise<T>) => {
      const results: [T, T] = [await step(pair[0]), await step(pair[1])];
      expect(await shown(pair[0])).toEqual(await shown(pair[1]));
      return results;
    };
    const line = (w: World, qty: number, from = w.wh) => ({
      itemId: w.A.item,
      qty,
      fromWarehouseId: from,
    });
    const undoStep = (ids: [string, string]) =>
      each((w) => cancelEntry(w.ctx, ids[pair.indexOf(w)]!, w.actor));
    await each((w) => receive(w, 1, 3)); // 6 units at 8.8333…, 53 in total
    const early = await each((w) => move(w, 'issue', line(w, 2)));
    const before = await shown(pair[0]);
    await correct(pair[0]);
    expect(await shown(pair[0])).toEqual(before);
    expect((await bin(pair[0]))[1]).toBeGreaterThan(before[0]!.rate + 5);

    await each((w) => move(w, 'issue', line(w, 0.375)));
    await each((w) => receive(w, 3, 30));
    await undoStep(early); // reversed after the correction, issued before it
    const others = [await secondWarehouse(pair[0]), await secondWarehouse(pair[1])];
    const other = (w: World) => others[pair.indexOf(w)]!;
    const transfer = await each((w) =>
      move(w, 'transfer', { ...line(w, 2), toWarehouseId: other(w) }),
    );
    const extra = await each((w) => receive(w, 4, 11, other(w)));
    await undoStep(extra);
    await undoStep(transfer);
    const { qty } = (await shown(pair[0]))[0]!;
    const emptied = await each((w) => move(w, 'issue', line(w, qty)));
    expect((await shown(pair[0]))[0]).toMatchObject({ qty: 0 });
    await undoStep(emptied);
  });

  it('shows the ledger value it does not carry apart, and only for a corrected item', async () => {
    const w = await world();
    await correct(w);
    await move(w, 'issue', { itemId: w.A.item, qty: 5, fromWarehouseId: w.wh });
    const rows = await withOrgCore(w.ctx, (tx) =>
      tx.execute(sql`select qty::float8 as qty,(qty*valuation_rate)::float8 as value,
        ledger_value_not_carried::float8 as apart from stk_cost_bins_report_v1
        where org_id=${w.org} order by item_id=${w.A.item}::uuid desc`),
    );
    // 50 came in as posted; the issue left at the corrected 20 each.
    expect([...rows]).toEqual([
      { qty: 0, value: 0, apart: -50 },
      { qty: 5, value: 50, apart: null },
    ]);
  });
});

it('the posted rate function uses the cutoff of the stock writers', async () => {
  const [row] =
    await owner`select prosrc from pg_proc where oid='public.stk_cost_posted_rates_v1(text,uuid)'::regprocedure`;
  expect(row!.prosrc).toContain(`if abs(q+r.qty_delta)<=${EPS} then next_rate := 0;`);
});

it('the posted value of a bin with next to nothing left is zero, corrected or not', async () => {
  const pair = [await world(), await world()] as const;
  for (const w of pair) await receive(w, 5, 2000000000);
  await correct(pair[0]);
  for (const w of pair)
    await move(w, 'issue', { itemId: w.A.item, qty: 9.9999999995, fromWarehouseId: w.wh });
  const posted = async (w: World) => {
    const [b] = await getBins(w.ctx, { itemId: w.A.item });
    return Number(b?.qty) * Number(b?.valuationRate);
  };
  expect(await posted(pair[1])).toBe(0);
  expect(await posted(pair[0])).toBe(0);
});

it('a booking keeps every digit of a ledger id above the safe integer range', async () => {
  const w = await world();
  await owner`select setval('stk_ledger_id_seq',9007199254740992,true)`;
  const receipt = await createEntry(
    w.ctx,
    {
      type: 'receipt',
      lines: [
        {
          itemId: w.A.item,
          qty: 1,
          rate: 10,
          toWarehouseId: w.wh,
        },
      ],
    },
    w.actor,
  );
  await submitEntry(w.ctx, receipt.id, w.actor);
  const row = await createBooking(w.ctx, {
    eventTypeId: w.A.type,
    start: new Date('2030-01-07T15:00:00Z'),
    forceResourceId: w.resource,
    overrideConflicts: true,
    attendeeName: 'Synthetic',
  });
  const [saved] =
    await owner`select ledger_position::text as position from stk_accruals where org_id=${w.org} and source_id=${row.id}`;
  const [intent] =
    await owner`select state,error from stock_work_intents where org_id=${w.org} and source_id=${row.id}`;
  expect({ saved: saved?.position, state: intent?.state, error: intent?.error }).toEqual({
    saved: '9007199254740993',
    state: 'settled',
    error: null,
  });
});

it('a service change saves its estimate with the movement that set it, not the one its reversal adds', async () => {
  const w = await world();
  await owner`update stk_consumption set item_id=${w.A.item},qty_per_unit=2
    where org_id=${w.org} and fin_product_id=${w.B.product}`;
  const booking = await visit(w);
  const original = await complete(w, booking);
  await receive(w, 5, 30);
  const selection = { mode: 'in_place', toProductId: w.B.product };
  const shown = await previewBookingServiceCorrection(w.ctx, booking, selection);
  await applyBookingServiceCorrection(
    w.ctx,
    booking,
    {
      selection,
      reason: 'Synthetic changed recipe',
      operationKey: randomUUID(),
      previewHash: shown.previewHash,
    },
    w.actor,
  );
  expect(await entryStatus(original)).toBe('cancelled');
  const [row] = await owner`select round(a.est_unit_cost,2)::text as estimate,
    round(l.valuation_rate,2)::text as frozen
    from stk_accruals a join stk_ledger l on l.id=a.ledger_position
    where a.org_id=${w.org} and a.source_id=${booking} and a.item_id=${w.A.item}`;
  expect(row?.estimate).toBe('21.11');
  expect(row?.frozen).toBe('21.11');
});

/** Every write of an action fails once, each in its own organization. Then either nothing was stored and
 *  the same request works when sent again, or the queued work finishes it. The result is always the same. */
describe('a failure in the middle, with no correction active', () => {
  const written = [
    ...['sched_bookings', 'stk_accruals', 'stk_entries', 'stk_entry_lines', 'stk_ledger'],
    ...['stk_bins', 'stock_work_intents', 'bg_jobs', 'doc_audit_log', 'pos_tickets'],
    ...['pos_ticket_lines', 'pos_payments', 'stk_corrections', 'sched_booking_status_log'],
  ];
  beforeAll(async () => {
    // Sequences do not roll back, so the count of writes survives the failure it causes.
    await owner.unsafe(`create sequence fixture_writes; create table fixture_fault (at bigint);
      insert into fixture_fault values (0); grant usage on sequence fixture_writes to public;
      create function fixture_fault() returns trigger language plpgsql security definer as $$
      begin
        if nextval('public.fixture_writes') = (select at from public.fixture_fault) then
          raise exception 'fixture failure at a write';
        end if;
        return null;
      end $$`);
    for (const table of written)
      await owner.unsafe(`create trigger fixture_fault after insert or update or delete on ${table}
        for each statement execute function fixture_fault()`);
  });
  afterAll(async () => {
    await owner.unsafe('drop function fixture_fault() cascade; drop table fixture_fault');
    await owner.unsafe('drop sequence fixture_writes');
  });
  const arm = async (at: number) => {
    await owner`update fixture_fault set at=${at}`;
    await owner`select setval('fixture_writes',1,false)`;
  };
  const books = async (w: World) => ({
    visits:
      await owner`select status,product_id=${w.A.product} as service_a from sched_bookings where org_id=${w.org}`,
    sales: await owner`select status from pos_tickets where org_id=${w.org}`,
    paid: await owner`select coalesce(sum(amount),0)::float8 as paid from pos_payments where org_id=${w.org}`,
    stock:
      await owner`select b.item_id=${w.A.item} as a,b.qty::float8 as bin,b.valuation_rate::float8 as rate,
        (select sum(l.qty_delta)::float8 from stk_ledger l where l.org_id=b.org_id and l.item_id=b.item_id) as moved
        from stk_bins b where b.org_id=${w.org} order by 1`,
    issues: await owner`select status,count(*)::int as n from stk_entries
        where org_id=${w.org} and type='issue' group by 1 order by 1`,
    estimates:
      await owner`select a.item_id=${w.A.item} as a,a.status,a.qty::float8 as qty,a.est_unit_cost::float8 as estimate,
        (select l.valuation_rate::float8 from stk_ledger l where l.id=a.ledger_position) as frozen,
        a.realized_value::float8 as realized
        from stk_accruals a where a.org_id=${w.org} order by 1,2,3`,
    open: await owner`select source,state,error from stock_work_intents
        where org_id=${w.org} and state in ('pending','blocked')`,
  });
  type Step = { ready: (w: World) => Promise<() => Promise<unknown>> };
  const steps: Record<string, Step> = {
    booking: {
      ready: async (w) => () =>
        createBooking(w.ctx, {
          eventTypeId: w.A.type,
          start: new Date('2030-01-07T15:00:00Z'),
          forceResourceId: w.resource,
          overrideConflicts: true,
          attendeeName: 'Synthetic',
        }),
    },
    completing: {
      ready: async (w) => {
        const id = await visit(w);
        return () => complete(w, id);
      },
    },
    undoing: {
      ready: async (w) => {
        const id = await visit(w);
        await complete(w, id);
        return () => undo(w, id);
      },
    },
    'correcting a service': {
      ready: async (w) => {
        const id = await visit(w);
        await complete(w, id);
        const selection = { mode: 'in_place', toProductId: w.B.product };
        const { previewHash } = await previewBookingServiceCorrection(w.ctx, id, selection);
        const operationKey = randomUUID();
        return () =>
          applyBookingServiceCorrection(
            w.ctx,
            id,
            { selection, reason: 'Synthetic', operationKey, previewHash },
            w.actor,
          );
      },
    },
    selling: {
      ready: async (w) => {
        await owner`insert into pos_shifts(org_id,status,opened_by) values (${w.org},'open',${w.boss})`;
        await owner`update fin_products set kind='product' where id=${w.A.product}`;
        const { paymentPolicyRevision } = await getPosSettings(w.ctx);
        const ticketId = randomUUID();
        return () =>
          submitTicket(w.ctx, {
            ticketId,
            paymentPolicyRevision,
            lines: [
              {
                kind: 'product',
                finProductId: w.A.product,
                description: 'Synthetic',
                qty: 1,
                unitPrice: 900,
              },
            ],
            payments: [{ method: 'cash', amount: 900, tendered: 900 }],
            actor: w.actor,
          });
      },
    },
  };

  it.each(Object.keys(steps))(
    '%s leaves money, stock and estimate in agreement',
    async (name) => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const clean = await world();
        const act = await steps[name]!.ready(clean);
        await arm(0);
        await act();
        const [{ last_value: writes } = {}] = await owner`select last_value from fixture_writes`;
        const expected = await books(clean);
        expect(expected.open).toEqual([]);
        expect(Number(writes)).toBeGreaterThan(3);
        for (let at = 1; at <= Number(writes); at += 1) {
          const w = await world();
          const again = await steps[name]!.ready(w);
          const before = await books(w);
          await arm(at);
          const refused = await again().then(
            () => false,
            () => true,
          );
          await arm(0);
          if (refused) {
            expect(await books(w), `write ${at} of ${name}, refused`).toEqual(before);
            await again();
          } else {
            const jobs =
              await owner`select job_id from stock_work_intents where org_id=${w.org} and state='pending'`;
            for (const job of jobs) await advanceJob(String(job.job_id));
          }
          expect(await books(w), `write ${at} of ${name}, finished`).toEqual(expected);
          await clients.pop()!.end({ timeout: 5 }); // one connection per world adds up
        }
      } finally {
        quiet.mockRestore();
      }
    },
    60_000,
  );
});
