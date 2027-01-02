import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import type postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';

/** Voiding a sale from its own page: the real service on the full schema. */
const boundary = vi.hoisted(() => ({ db: vi.fn() }));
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
vi.mock('$server/events/emit', () => ({ emitHubEvent: async () => undefined }));
vi.mock('./naming-series', () => ({ nextSerialId: async () => `FIXTURE-${randomUUID()}` }));
vi.mock('./modules.service', () => ({ isModuleEnabled: async () => true }));

import {
  openCompletionNativeChild,
  type CompletionNativeChild,
} from './booking-completion.native-setup';
import {
  changePaymentMethod,
  closeShift,
  getPosSettings,
  getTicket,
  listTickets,
  openShift,
  submitTicket,
  updatePosSettings,
  voidTicket,
} from './pos.service';
import { addLedgerEntry, createPlan, creditBalance } from './pos-accounts.service';
import { redeemSession } from './pos-packages.service';
import { getSaleVoid } from './pos/sale-void';
import { withoutBoundValues } from '../../routes/api/pos/_errors';
import { cancelBooking, setBookingStatus } from './scheduling-bookings.service';
import { accrueConsumption } from './stock-accruals.service';
import { createEntry, submitEntry } from './stock.service';

let child: CompletionNativeChild;
let owner: postgres.Sql;
const connections: postgres.Sql[] = [];

beforeAll(async () => {
  child = await openCompletionNativeChild();
  owner = child.owner;
  boundary.db.mockReturnValue(drizzle(owner));
}, 180_000);
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await Promise.all(connections.map((connection) => connection.end({ timeout: 5 })));
  await child?.close();
});

function context(org: string, profile: string): CoreCtx {
  const connection = child.connect();
  connections.push(connection);
  return {
    db: drizzle(connection) as unknown as CoreCtx['db'],
    tenantId: org,
    profileId: profile,
  };
}

const one = async (query: PromiseLike<readonly unknown[]>) =>
  (await query)[0] as Record<string, unknown>;

async function person(org: string) {
  const id = randomUUID();
  await owner`insert into auth.users(id,email) values (${id},${id + '@example.test'})`;
  await owner`insert into profiles(id,email) values (${id},${id + '@example.test'})`;
  await owner`insert into organization_members(organization_id,profile_id,role) values (${org},${id},'owner')`;
  return id;
}

async function world() {
  const org = randomUUID();
  await owner`insert into organizations(id,name) values (${org},'Void fixture')`;
  const profile = await person(org);
  const actor = { id: profile, name: 'Fixture manager' };
  const ctx = context(org, profile);
  const party = String(
    (
      await one(
        owner`insert into parties(org_id,type,name) values (${org},'person','Fixture client') returning id`,
      )
    ).id,
  );
  const warehouse = String(
    (
      await one(
        owner`insert into stk_warehouses(org_id,name,is_default) values (${org},'Fixture',true) returning id`,
      )
    ).id,
  );
  const item = String(
    (
      await one(
        owner`insert into stk_items(org_id,code,name) values (${org},'SUN','Fixture item') returning id`,
      )
    ).id,
  );
  const product = String(
    (
      await one(
        owner`insert into fin_products(org_id,code,name,unit_price,kind) values (${org},'SUN','Fixture product',100,'product') returning id`,
      )
    ).id,
  );
  await owner`insert into stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${org},${product},${item},1)`;
  const receipt = await createEntry(
    ctx,
    { type: 'receipt', lines: [{ itemId: item, qty: 20, rate: 1, toWarehouseId: warehouse }] },
    actor,
  );
  await submitEntry(ctx, receipt.id, actor);
  await updatePosSettings(ctx, {
    methods: [
      { id: 'cash', label: 'Cash', enabled: true, takesTendered: true, drawsOnCredit: false },
      { id: 'card', label: 'Card', enabled: true, takesTendered: false, drawsOnCredit: false },
      { id: 'credit', label: 'Credit', enabled: true, takesTendered: false, drawsOnCredit: true },
    ],
  });
  await openShift(ctx, { openingFloat: { cash: 50 }, actor });
  return { org, profile, actor, ctx, party, item, product };
}
type World = Awaited<ReturnType<typeof world>>;

async function sale(
  w: World,
  payments: { method: string; amount: number }[] = [{ method: 'cash', amount: 100 }],
  extra: { partyId?: string | null; planId?: string } = {},
) {
  const settings = await getPosSettings(w.ctx);
  const total = payments.reduce((sum, p) => sum + p.amount, 0);
  const { ticket } = await submitTicket(w.ctx, {
    paymentPolicyRevision: settings.paymentPolicyRevision,
    lines: [
      extra.planId
        ? {
            kind: 'service',
            description: 'Instalment',
            qty: 1,
            unitPrice: total,
            planId: extra.planId,
          }
        : {
            kind: 'product',
            finProductId: w.product,
            description: 'Fixture product',
            qty: 1,
            unitPrice: total,
          },
    ],
    payments,
    partyId: extra.partyId === undefined ? w.party : extra.partyId,
    actor: w.actor,
  });
  return ticket.id;
}

const topUp = (w: World, amount: number) =>
  addLedgerEntry(w.ctx, {
    client: { partyId: w.party },
    kind: 'deposit',
    amount,
    currency: 'PEN',
    actor: w.actor,
  });

type Refund = 'cash' | 'credit' | 'none';
/** What the page of the sale shows now, as the value its dialog sends back. */
const seen = async (w: World, id: string) =>
  (await getSaleVoid(w.ctx, { id, submittedAt: new Date() })).paymentsRevision;
const fromPage = async (
  w: World,
  id: string,
  refund: Refund = 'cash',
  reason = 'Charged by mistake',
) =>
  voidTicket(w.ctx, id, w.actor, {
    purpose: 'page',
    reason,
    refund,
    paymentsRevision: await seen(w, id),
  });
const row = (id: string) => one(owner`select * from pos_tickets where id=${id}`);
const refunds = (id: string) =>
  owner`select method, amount::float8 as amount, shift_id from pos_payments
    where ticket_id=${id} and metadata->>'voidOf'=${id} order by method`;
const onHand = async (w: World) =>
  Number(
    (await one(owner`select sum(qty_delta)::float8 as q from stk_ledger where item_id=${w.item}`))
      .q,
  );
/** Refused, and nothing about the sale or its money moved. */
async function refused(w: World, id: string, code: string, refund: Refund = 'cash') {
  await expect(fromPage(w, id, refund)).rejects.toMatchObject({ code });
  expect((await row(id)).status).toBe('submitted');
  expect(await refunds(id)).toHaveLength(0);
}

/** A package the sale sold, with nothing drawn from it yet. */
async function packageOf(w: World, id: string) {
  const line = await one(owner`select id from pos_ticket_lines where ticket_id=${id}`);
  const grant = await one(owner`insert into pos_package_grants
    (org_id,party_id,source_ticket_id,source_line_id,package_product_id,service_product_id,sessions_total)
    values (${w.org},${w.party},${id},${String(line.id)},${w.product},${w.product},3) returning id`);
  return String(grant.id);
}

describe('void a sale from its page', () => {
  it('saves the trimmed reason with the sale, who and when, and returns stock and cash once', async () => {
    const w = await world();
    const id = await sale(w);
    await owner`update pos_tickets set metadata='{"kept":"yes"}' where id=${id}`;
    expect(await onHand(w)).toBe(19);
    await fromPage(w, id, 'cash', '  Charged as cash by mistake \n');
    const stored = await row(id);
    expect(stored).toMatchObject({
      status: 'void',
      voided_by: w.profile,
      metadata: { kept: 'yes', voidReason: 'Charged as cash by mistake' },
    });
    expect(Math.abs(Date.now() - Date.parse(String(stored.voided_at)))).toBeLessThan(60_000);
    expect(await onHand(w)).toBe(20);
    expect(await refunds(id)).toMatchObject([{ method: 'cash', amount: -100 }]);
  });

  it('refuses a missing, blank or too long reason', async () => {
    const w = await world();
    const id = await sale(w);
    for (const reason of [undefined, '', '  \n '])
      await expect(
        voidTicket(w.ctx, id, w.actor, { purpose: 'page', reason }),
      ).rejects.toMatchObject({ code: 'void_reason_required' });
    await expect(fromPage(w, id, 'cash', 'x'.repeat(201))).rejects.toMatchObject({
      code: 'void_reason_too_long',
    });
    expect((await row(id)).status).toBe('submitted');
    await fromPage(w, id, 'cash', 'x'.repeat(200));
    expect((await row(id)).status).toBe('void');
  });

  it('never set means 7 days: until the end of the seventh day after the sale in the org time zone', async () => {
    const w = await world();
    const late = await sale(w);
    const inTime = await sale(w);
    expect(
      await one(owner`select void_window_days from pos_settings where org_id=${w.org}`),
    ).toEqual({ void_window_days: null });
    // 1 December, 23:30 in Lima: already 2 December in UTC.
    await owner`update pos_tickets set submitted_at='2026-12-02T04:30:00Z' where org_id=${w.org}`;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-09T05:00:00Z') });
    await refused(w, late, 'void_too_old');
    expect(
      await getSaleVoid(w.ctx, { id: late, submittedAt: new Date('2026-12-02T04:30:00Z') }),
    ).toMatchObject({ windowDays: 7, lastDay: '2026-12-08', tooOld: true });
    vi.setSystemTime(new Date('2026-12-09T04:59:59Z'));
    await fromPage(w, inTime);
    expect((await row(inTime)).status).toBe('void');
  });

  it('counts the days in the time zone of the organization, not of the server', async () => {
    const w = await world();
    const id = await sale(w);
    await owner`insert into fin_settings(org_id,timezone) values (${w.org},'Asia/Tokyo')
      on conflict (org_id) do update set timezone=excluded.timezone`;
    // 2 December 00:30 in Tokyo, so the last day is 9 December in Tokyo.
    await owner`update pos_tickets set submitted_at='2026-12-01T15:30:00Z' where id=${id}`;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-09T15:00:00Z') });
    await refused(w, id, 'void_too_old');
    vi.setSystemTime(new Date('2026-12-09T14:59:00Z'));
    await fromPage(w, id);
    expect((await row(id)).status).toBe('void');
  });

  it('zero days allows only sales of today', async () => {
    const w = await world();
    await updatePosSettings(w.ctx, { voidWindowDays: 0 });
    const id = await sale(w);
    await owner`update pos_tickets set submitted_at='2026-12-01T15:00:00Z' where id=${id}`;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-02T05:00:00Z') });
    await refused(w, id, 'void_too_old');
    vi.setSystemTime(new Date('2026-12-02T04:59:00Z'));
    await fromPage(w, id);
    expect((await row(id)).status).toBe('void');
  });

  it('the first setting an organization ever saves can be the days', async () => {
    const org = randomUUID();
    await owner`insert into organizations(id,name) values (${org},'First save fixture')`;
    const ctx = context(org, await person(org));
    expect((await updatePosSettings(ctx, { voidWindowDays: 3 })).voidWindowDays).toBe(3);
  });

  it('the setting belongs to one organization, keeps other settings and refuses values out of range', async () => {
    const [a, b] = [await world(), await world()];
    const before = await getPosSettings(a.ctx);
    expect(before.voidWindowDays).toBe(7);
    expect((await updatePosSettings(a.ctx, { voidWindowDays: 30 })).voidWindowDays).toBe(30);
    expect((await updatePosSettings(a.ctx, { shiftMode: 'manual' })).voidWindowDays).toBe(30);
    expect((await getPosSettings(a.ctx)).methods).toEqual(before.methods);
    expect((await getPosSettings(b.ctx)).voidWindowDays).toBe(7);
    for (const voidWindowDays of [-1, 366, 1.5, Number.NaN])
      await expect(updatePosSettings(a.ctx, { voidWindowDays })).rejects.toMatchObject({
        code: 'invalid_void_window',
      });
    await expect(
      owner`update pos_settings set void_window_days=366 where org_id=${a.org}`,
    ).rejects.toThrow(/check/);
  });

  it('a real tax document refuses the void; a test, rejected or failed one does not', async () => {
    const w = await world();
    const emission = (id: string, environment: string, status: string) =>
      owner`insert into pos_emissions(org_id,ticket_id,doc_type,serie,correlativo,environment,status)
        values (${w.org},${id},'03','B001',${Math.floor(Math.random() * 1e8)},${environment},${status})`;
    for (const [status, code] of [
      ['accepted', 'emitted'],
      ['pending', 'emission_pending'],
    ] as const) {
      const id = await sale(w);
      await emission(id, 'prod', status);
      await refused(w, id, code, 'none');
    }
    for (const [environment, status] of [
      ['beta', 'accepted'],
      ['prod', 'rejected'],
      ['prod', 'error'],
    ] as const) {
      const id = await sale(w);
      await emission(id, environment, status);
      await fromPage(w, id);
      expect((await row(id)).status).toBe('void');
    }
  });

  it('a closed till keeps its totals: the refund goes into the till open now', async () => {
    const w = await world();
    const id = await sale(w);
    const sold = String((await row(id)).shift_id);
    await closeShift(w.ctx, { counted: { cash: 150 }, actor: w.actor });
    const closed = await one(owner`select * from pos_shifts where id=${sold}`);
    await refused(w, id, 'no_open_shift');
    const now = await openShift(w.ctx, { openingFloat: { cash: 200 }, actor: w.actor });
    await fromPage(w, id);
    expect(await refunds(id)).toMatchObject([{ amount: -100, shift_id: now.id }]);
    expect(await one(owner`select * from pos_shifts where id=${sold}`)).toEqual(closed);
  });

  it('card and cash go back by the method they came in, and the page names what the till cannot send', async () => {
    const w = await world();
    const id = await sale(w, [
      { method: 'cash', amount: 30 },
      { method: 'card', amount: 70 },
    ]);
    const { money } = await getSaleVoid(w.ctx, { id, submittedAt: new Date() });
    expect(money.sort((x, y) => x.amount - y.amount)).toEqual([
      { method: 'cash', label: 'Cash', amount: 30, drawer: true },
      { method: 'card', label: 'Card', amount: 70, drawer: false },
    ]);
    await fromPage(w, id);
    expect(await refunds(id)).toMatchObject([
      { method: 'card', amount: -70 },
      { method: 'cash', amount: -30 },
    ]);
  });

  it('no refund and store credit move no money out of the till', async () => {
    const w = await world();
    const none = await sale(w);
    const credit = await sale(w);
    await closeShift(w.ctx, { counted: { cash: 250 }, actor: w.actor });
    await fromPage(w, none, 'none');
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(0);
    await fromPage(w, credit, 'credit');
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(100);
    expect(await refunds(none)).toHaveLength(0);
    expect(await refunds(credit)).toHaveLength(0);
  });

  it('store credit needs a client on the sale', async () => {
    const w = await world();
    const id = await sale(w, undefined, { partyId: null });
    await refused(w, id, 'no_party', 'credit');
  });

  it('a sale paid only with store credit gives it back exactly once', async () => {
    const w = await world();
    await topUp(w, 150);
    const id = await sale(w, [{ method: 'credit', amount: 100 }]);
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(50);
    expect(await getSaleVoid(w.ctx, { id, submittedAt: new Date() })).toMatchObject({
      creditUsed: 100,
      moneyOutside: null,
      money: [],
    });
    await fromPage(w, id, 'none'); // what the page sends: nothing came in from outside
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(150);
    const again = await sale(w, [{ method: 'credit', amount: 100 }]);
    await fromPage(w, again, 'credit'); // what another screen can send
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(150);
  });

  it('a sale paid partly with store credit gives the credit back once, and the cash from the till or as credit', async () => {
    const w = await world();
    await topUp(w, 40);
    const mixed = [
      { method: 'credit', amount: 40 },
      { method: 'cash', amount: 60 },
    ];
    const id = await sale(w, mixed);
    await fromPage(w, id, 'cash');
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(40);
    expect((await refunds(id)).filter((r) => r.method === 'cash').map((r) => r.amount)).toEqual([
      -60,
    ]);
    const asCredit = await sale(w, mixed);
    await fromPage(w, asCredit, 'credit');
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(100);
    expect(await refunds(asCredit)).toHaveLength(0);
  });

  it('an old sale whose store credit sits under cash says nothing came from outside, and gives the credit once', async () => {
    const w = await world();
    await topUp(w, 100);
    for (const refund of ['none', 'credit', 'cash'] as const) {
      const id = await sale(w, [{ method: 'credit', amount: 100 }]);
      // A sale from before credit payments were stamped and their method was fixed.
      await owner`update pos_payments set method='cash', metadata=metadata - 'paidWithCredit'
        where ticket_id=${id}`;
      const shown = await getSaleVoid(w.ctx, { id, submittedAt: new Date() });
      expect(shown).toMatchObject({ creditUsed: 100, moneyOutside: 0 });
      await fromPage(w, id, refund);
      expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(100);
      // `cash` takes back the cash the till never received.
      expect((await refunds(id)).map((r) => Number(r.amount))).toEqual(
        refund === 'cash' ? [-100] : [],
      );
    }
  });

  it.each([
    ['in-place', true, 100],
    ['in-place', false, 40],
    ['correction pairs', true, 100],
    ['correction pairs', false, 40],
  ] as const)(
    'legacy cash relabelled as credit counts as outside money (%s, arrived: %s)',
    async (path, arrived, balance) => {
      const w = await world();
      await topUp(w, 40);
      const id = await sale(w, [
        { method: 'cash', amount: 60 },
        { method: 'credit', amount: 40 },
      ]);
      await owner`update pos_payments set metadata=metadata - 'paidWithCredit'
        where ticket_id=${id}`;
      const cash = await one(owner`select id, shift_id from pos_payments
        where ticket_id=${id} and method='cash'`);
      if (path === 'in-place') {
        await owner`update pos_payments set method='credit',
          metadata='{"soldWith":"cash","changedFrom":"cash"}' where id=${String(cash.id)}`;
      } else {
        const correction = JSON.stringify({ kind: 'correction', correctionOf: cash.id });
        await owner`insert into pos_payments (org_id, ticket_id, shift_id, method, amount, metadata)
          values (${w.ctx.tenantId}, ${id}, ${String(cash.shift_id)}, 'cash', -60, ${correction}::text::jsonb),
                 (${w.ctx.tenantId}, ${id}, ${String(cash.shift_id)}, 'credit', 60, ${correction}::text::jsonb)`;
      }
      const shown = await getSaleVoid(w.ctx, { id, submittedAt: new Date() });
      expect(shown).toMatchObject({ creditUsed: 40, moneyOutside: 60 });
      await voidTicket(w.ctx, id, w.actor, {
        refund: 'credit',
        purpose: 'page',
        paymentsRevision: shown.paymentsRevision,
        reason: 'Correct the sale',
        neverArrived: arrived ? [] : [String(cash.id)],
      });
      expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(balance);
      expect(await refunds(id)).toHaveLength(0);
    },
  );

  it('store credit moved to another credit method is confirmed again before the void', async () => {
    const w = await world();
    await updatePosSettings(w.ctx, {
      methods: ['cash', 'credit', 'voucher'].map((id) => ({
        id,
        label: id,
        enabled: true,
        takesTendered: id === 'cash',
        drawsOnCredit: id !== 'cash',
      })),
    });
    await topUp(w, 40);
    const id = await sale(w, [
      { method: 'cash', amount: 60 },
      { method: 'credit', amount: 40 },
    ]);
    const paymentsRevision = await seen(w, id);
    // Possible before the method of a credit payment was fixed (`store_credit_change`).
    await owner`update pos_payments set method='voucher' where ticket_id=${id} and method='credit'`;
    await expect(
      voidTicket(w.ctx, id, w.actor, {
        purpose: 'page',
        reason: 'Fixture',
        refund: 'cash',
        paymentsRevision,
      }),
    ).rejects.toMatchObject({ code: 'payments_changed' });
    expect((await row(id)).status).toBe('submitted');
    expect(await refunds(id)).toHaveLength(0);
    await fromPage(w, id);
    expect(await refunds(id)).toMatchObject([
      { method: 'cash', amount: -60 },
      { method: 'voucher', amount: -40 },
    ]);
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(40);
  });

  it('two people at once: one voids, the other is told it is already void, one refund', async () => {
    const w = await world();
    const other = await person(w.org);
    const second = { id: other, name: 'Second manager' };
    const otherCtx = context(w.org, other);
    await openShift(otherCtx, { openingFloat: { cash: 200 }, actor: second });
    const id = await sale(w);
    const results = await Promise.allSettled([
      fromPage(w, id, 'cash', 'First'),
      voidTicket(otherCtx, id, second, {
        purpose: 'page',
        reason: 'Second',
        refund: 'cash',
        paymentsRevision: await seen(w, id),
      }),
    ]);
    const lost = results.filter((r) => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ reason: { code: 'already_void' } });
    expect(await refunds(id)).toHaveLength(1);
    const winner = results[0].status === 'fulfilled' ? ['First', w.profile] : ['Second', other];
    const stored = await row(id);
    expect([(stored.metadata as { voidReason: string }).voidReason, stored.voided_by]).toEqual(
      winner,
    );
    // A later try changes neither the reason nor the money.
    await expect(fromPage(w, id, 'cash', 'Later')).rejects.toMatchObject({ code: 'already_void' });
    expect((await row(id)).metadata).toEqual(stored.metadata);
  });

  const packageStatus = async (grant: string) =>
    (await one(owner`select status from pos_package_grants where id=${grant}`)).status;
  /** Resolves once another connection of this database waits for a lock of this kind. */
  async function waitsFor(kind: string) {
    for (let i = 0; i < 200; i++) {
      const waiting = await owner`select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
        where not l.granted and l.locktype = ${kind} and a.datname = current_database()`;
      if (waiting.length) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`nothing waits for a ${kind} lock`);
  }

  it('refuses a sale whose package was already used', async () => {
    const w = await world();
    const id = await sale(w);
    const grant = await packageOf(w, id);
    await owner`insert into pos_package_redemptions(org_id,grant_id,booking_id)
      values (${w.org},${grant},${randomUUID()})`;
    await refused(w, id, 'package_in_use');
  });

  it('a session used while the void waits for stock refuses the void and keeps the package', async () => {
    const w = await world();
    const id = await sale(w);
    const grant = await packageOf(w, id);
    const second = context(w.org, w.profile);
    const gate = child.connect();
    connections.push(gate);
    let attempt!: Promise<unknown>;
    await gate.begin(async (held) => {
      await held`select pg_advisory_xact_lock(hashtextextended('minion:stock-write:v1:' || ${w.org}::text, 0))`;
      attempt = fromPage(w, id).catch((e: unknown) => e);
      await waitsFor('advisory');
      await redeemSession(second, { grantId: grant, actor: w.actor });
    });
    expect(await attempt).toMatchObject({ code: 'package_in_use' });
    expect((await row(id)).status).toBe('submitted');
    expect(await packageStatus(grant)).toBe('active');
    expect(await refunds(id)).toHaveLength(0);
    expect(await onHand(w)).toBe(19);
  });

  it('a session being used at the same moment is waited for, and then refuses the void', async () => {
    const w = await world();
    const id = await sale(w);
    const grant = await packageOf(w, id);
    const other = child.connect();
    connections.push(other);
    let attempt!: Promise<unknown>;
    await other.begin(async (redeeming) => {
      // What `redeemSessionInTx` does, held open before its commit.
      await redeeming`select id from pos_package_grants where id=${grant} for update`;
      attempt = fromPage(w, id).catch((e: unknown) => e);
      await waitsFor('transactionid');
      await redeeming`insert into pos_package_redemptions(org_id,grant_id) values (${w.org},${grant})`;
    });
    expect(await attempt).toMatchObject({ code: 'package_in_use' });
    expect((await row(id)).status).toBe('submitted');
    expect(await packageStatus(grant)).toBe('active');
  });

  it('a payment corrected after the page was read refuses the void until it is confirmed again', async () => {
    const w = await world();
    const id = await sale(w);
    const confirmed = await seen(w, id);
    const payment = await one(owner`select id from pos_payments where ticket_id=${id}`);
    await changePaymentMethod(w.ctx, id, String(payment.id), {
      method: 'card',
      reason: 'Fixture',
      actor: w.actor,
      canCorrectClosed: true,
    });
    for (const paymentsRevision of [confirmed, undefined])
      await expect(
        voidTicket(w.ctx, id, w.actor, {
          purpose: 'page',
          reason: 'Fixture',
          refund: 'cash',
          paymentsRevision,
        }),
      ).rejects.toMatchObject({ code: 'payments_changed' });
    expect((await row(id)).status).toBe('submitted');
    expect(await refunds(id)).toHaveLength(0);
    expect(await onHand(w)).toBe(19);
    await fromPage(w, id);
    expect(await refunds(id)).toMatchObject([{ method: 'card', amount: -100 }]);
  });

  it('a sale paid with 80 methods is confirmed with a value of fixed length', async () => {
    const w = await world();
    const methods = Array.from({ length: 80 }, (_, i) => `method-${String(i).padStart(33, '0')}`);
    expect(methods[0]).toHaveLength(40); // the longest id the settings accept
    await updatePosSettings(w.ctx, {
      methods: methods.map((id) => ({
        id,
        label: id,
        enabled: true,
        takesTendered: false,
        drawsOnCredit: false,
      })),
    });
    const id = await sale(
      w,
      methods.map((method) => ({ method, amount: 1 })),
    );
    const before = await seen(w, id);
    expect(before).toMatch(/^[0-9a-f]{64}$/); // what the route accepts
    await owner`update pos_payments set method=${methods[1]!} where ticket_id=${id} and method=${methods[0]!}`;
    expect(await seen(w, id)).not.toBe(before);
    await fromPage(w, id);
    expect(await refunds(id)).toHaveLength(79);
  });

  it('a payment corrected while the void waits for the sale is seen before anything is written', async () => {
    const w = await world();
    const id = await sale(w);
    const other = child.connect();
    connections.push(other);
    let attempt!: Promise<unknown>;
    await other.begin(async (correcting) => {
      await correcting`select id from pos_tickets where id=${id} for update`;
      attempt = fromPage(w, id).catch((e: unknown) => e);
      await waitsFor('transactionid');
      await correcting`update pos_payments set method='card' where ticket_id=${id}`;
    });
    expect(await attempt).toMatchObject({ code: 'payments_changed' });
    expect((await row(id)).status).toBe('submitted');
    expect(await refunds(id)).toHaveLength(0);
  });

  it('a sale dated later than now is refused, also later today and at local midnight with zero days', async () => {
    const w = await world();
    const id = await sale(w);
    const dated = (at: string) => owner`update pos_tickets set submitted_at=${at} where id=${id}`;
    await dated('2026-12-01T22:00:00Z'); // the same day in Lima, four hours ahead
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T18:00:00Z') });
    await refused(w, id, 'void_future_sale');
    expect(
      await getSaleVoid(w.ctx, { id, submittedAt: new Date('2026-12-01T22:00:00Z') }),
    ).toMatchObject({ inFuture: true, tooOld: false });
    await updatePosSettings(w.ctx, { voidWindowDays: 0 });
    await dated('2026-12-02T05:00:00Z'); // 2 December 00:00 in Lima
    vi.setSystemTime(new Date('2026-12-02T04:59:59.999Z'));
    await refused(w, id, 'void_future_sale');
    vi.setSystemTime(new Date('2026-12-02T05:00:00Z'));
    await fromPage(w, id);
    expect((await row(id)).status).toBe('void');
  });

  it('gives the reason the page shows first, also when the person has no till open', async () => {
    const w = await world();
    const id = await sale(w);
    await closeShift(w.ctx, { counted: { cash: 150 }, actor: w.actor });
    await owner`update pos_tickets set submitted_at='2026-01-05T15:00:00Z' where id=${id}`;
    await refused(w, id, 'void_too_old');
    await owner`insert into pos_emissions(org_id,ticket_id,doc_type,serie,correlativo,environment,status)
      values (${w.org},${id},'03','B001',7,'prod','accepted')`;
    await refused(w, id, 'emitted');
  });

  it('the reason is read with the sale, and is in no list', async () => {
    const w = await world();
    const id = await sale(w);
    await owner`update pos_tickets set metadata='{"kept":"yes"}' where id=${id}`;
    await fromPage(w, id, 'cash', 'Private words');
    expect((await getTicket(w.ctx, id))?.ticket.metadata).toMatchObject({
      voidReason: 'Private words',
    });
    const listed = (await listTickets(w.ctx)).find((ticket) => ticket.id === id);
    expect(listed).toMatchObject({ status: 'void', metadata: { kept: 'yes' } });
    expect(JSON.stringify(listed)).not.toContain('Private words');
  });

  it('a void that fails in the database passes on no word of the reason', async () => {
    const w = await world();
    const id = await sale(w);
    const failure = async () => {
      try {
        await fromPage(w, id, 'cash', 'Private words');
      } catch (e) {
        return e as Error;
      }
      throw new Error('the void did not fail');
    };
    await owner.unsafe(
      `alter table pos_tickets add constraint void_fixture_fails check (org_id <> '${w.org}' or status <> 'void') not valid`,
    );
    try {
      const raw = await failure();
      expect(inspect(raw, { depth: 9, showHidden: true })).toContain('Private words');
      const safe = withoutBoundValues(raw) as Error;
      expect(inspect(safe, { depth: 9, showHidden: true })).not.toContain('Private words');
      expect(safe.message).toContain('23514 void_fixture_fails');
      expect(safe.stack).toContain('    at ');
    } finally {
      await owner.unsafe('alter table pos_tickets drop constraint void_fixture_fails');
    }
    expect((await row(id)).status).toBe('submitted');
  });

  it('voiding an instalment makes only that instalment due again', async () => {
    const w = await world();
    const plan = await createPlan(w.ctx, {
      client: { partyId: w.party },
      title: 'Fixture plan',
      totalAmount: 100,
      actor: w.actor,
    });
    const first = await sale(w, [{ method: 'cash', amount: 40 }], { planId: plan.id });
    const last = await sale(w, [{ method: 'cash', amount: 60 }], { planId: plan.id });
    const status = async () =>
      (await one(owner`select status from pos_payment_plans where id=${plan.id}`)).status;
    expect(await status()).toBe('settled');
    await fromPage(w, last);
    expect(await status()).toBe('open');
    expect((await row(first)).status).toBe('submitted');
    expect(await refunds(last)).toMatchObject([{ amount: -60 }]);
  });

  it('refuses a reconciled sale and a sale of a closed month', async () => {
    const w = await world();
    const reconciled = await sale(w);
    await owner`update pos_tickets set invoice_provider_ref='FIXTURE-1' where id=${reconciled}`;
    await refused(w, reconciled, 'reconciled');
    const locked = await sale(w);
    await owner`insert into pos_period_locks(org_id,period,locked_by)
      select ${w.org}, to_char(submitted_at at time zone 'America/Lima','YYYY-MM'), ${w.profile}
      from pos_tickets where id=${locked}`;
    await refused(w, locked, 'period_locked');
  });

  it('a linked appointment is reported to the page and stays as it is', async () => {
    const w = await world();
    const id = await sale(w);
    const eventType = await one(owner`insert into sched_event_types(org_id,slug,title,length)
      values (${w.org},${'fixture-' + randomUUID()},'Fixture service',15) returning id`);
    const resource = await one(
      owner`insert into sched_resources(org_id,name) values (${w.org},'Fixture resource') returning id`,
    );
    const booking = await one(owner`insert into sched_bookings
      (org_id,uid,event_type_id,resource_id,title,start_time,end_time,status)
      values (${w.org},${randomUUID()},${String(eventType.id)},${String(resource.id)},'Fixture',
        '2030-01-07T15:00:00Z','2030-01-07T15:15:00Z','accepted') returning id`);
    await owner`update pos_ticket_lines set booking_id=${String(booking.id)} where ticket_id=${id}`;
    expect((await getSaleVoid(w.ctx, { id, submittedAt: new Date() })).appointments).toMatchObject([
      { id: booking.id, status: 'accepted' },
    ]);
    await fromPage(w, id);
    expect(
      (await one(owner`select status from sched_bookings where id=${String(booking.id)}`)).status,
    ).toBe('accepted');
  });

  it('a payment that never arrived is marked, gives nothing back and leaves the rest to choose', async () => {
    const w = await world();
    const id = await sale(w, [
      { method: 'cash', amount: 30 },
      { method: 'card', amount: 70 },
    ]);
    const card = await one(
      owner`select id from pos_payments where ticket_id=${id} and method='card'`,
    );
    await voidTicket(w.ctx, id, w.actor, {
      purpose: 'page',
      reason: 'Not in the bank',
      refund: 'cash',
      neverArrived: [String(card.id)],
      paymentsRevision: await seen(w, id),
    });
    expect(await refunds(id)).toMatchObject([{ method: 'cash', amount: -30 }]);
    expect((await row(id)).metadata).toMatchObject({ voidReason: 'Not in the bank' });
    const marked = await one(owner`select metadata from pos_payments where id=${String(card.id)}`);
    expect(marked.metadata).toMatchObject({ neverArrived: { reason: 'Not in the bank' } });
  });
});

describe('void a sale from the other screens', () => {
  const LONG_AGO = '2026-01-05T15:00:00Z';
  const old = (id: string) => owner`update pos_tickets set submitted_at=${LONG_AGO} where id=${id}`;
  type Purpose = 'till' | 'appointment' | 'recharge';
  const from = async (
    w: World,
    id: string,
    purpose: Purpose,
    over: { bookingId?: string; refund?: Refund; preserveMissedVisit?: boolean } = {},
  ) =>
    voidTicket(w.ctx, id, w.actor, {
      purpose,
      refund: 'cash',
      paymentsRevision: await seen(w, id),
      ...over,
    });

  /** A treatment that reserves one item, and an agenda to book it in. */
  async function agenda(w: World) {
    const service = String(
      (
        await one(owner`insert into fin_products(org_id,code,name,unit_price,kind)
          values (${w.org},'TREAT','Fixture treatment',100,'service') returning id`)
      ).id,
    );
    await owner`insert into stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${w.org},${service},${w.item},1)`;
    const eventType = await one(owner`insert into sched_event_types(org_id,slug,title,length)
      values (${w.org},${'fixture-' + randomUUID()},'Fixture service',15) returning id`);
    const resource = await one(
      owner`insert into sched_resources(org_id,name) values (${w.org},'Fixture resource') returning id`,
    );
    const book = async (groupId: string | null = null, status = 'accepted') => {
      const id = String(
        (
          await one(owner`insert into sched_bookings
            (org_id,uid,event_type_id,resource_id,product_id,party_id,title,start_time,end_time,status,metadata)
            values (${w.org},${randomUUID()},${String(eventType.id)},${String(resource.id)},${service},${w.party},'Fixture',
              '2030-01-07T15:00:00Z','2030-01-07T15:15:00Z',${status},${JSON.stringify(groupId ? { groupId } : {})}::text::jsonb) returning id`)
        ).id,
      );
      if (status === 'accepted')
        await accrueConsumption(w.ctx, { source: 'booking', sourceId: id, finProductId: service });
      return id;
    };
    const charge = async (bookings: (string | null)[]) => {
      const { ticket } = await submitTicket(w.ctx, {
        paymentPolicyRevision: (await getPosSettings(w.ctx)).paymentPolicyRevision,
        lines: bookings.map((bookingId) => ({
          kind: 'service' as const,
          finProductId: service,
          description: 'Fixture treatment',
          qty: 1,
          unitPrice: 100,
          ...(bookingId ? { bookingId } : {}),
        })),
        payments: [{ method: 'cash', amount: 100 * bookings.length }],
        partyId: w.party,
        actor: w.actor,
      });
      return ticket.id;
    };
    return { service, book, charge };
  }
  const bookingStatus = async (id: string) =>
    (await one(owner`select status from sched_bookings where id=${id}`)).status;
  const reserved = async (w: World) =>
    Number(
      (
        await one(
          owner`select coalesce(sum(qty),0)::float8 as q from stk_accruals where org_id=${w.org} and status='open'`,
        )
      ).q,
    );

  it('the list of the till asks no reason, and the day limit holds', async () => {
    const w = await world();
    const today = await sale(w);
    await from(w, today, 'till');
    expect((await row(today)).status).toBe('void');
    expect((await row(today)).metadata ?? {}).not.toHaveProperty('voidPurpose');
    const id = await sale(w);
    await old(id);
    await expect(from(w, id, 'till')).rejects.toMatchObject({ code: 'void_too_old' });
    // The same without naming any purpose, as code inside the server would.
    await expect(voidTicket(w.ctx, id, w.actor, {})).rejects.toMatchObject({
      code: 'void_too_old',
    });
    expect((await row(id)).status).toBe('submitted');
  });

  it('cancelling a paid appointment has no day limit: sale, appointment and reserved stock in one step', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const visit = randomUUID();
    const [first, second, otherDay] = [await book(visit), await book(visit), await book()];
    expect(await reserved(w)).toBe(3);
    const id = await charge([first, second, otherDay]);
    await old(id);
    await from(w, id, 'appointment', { bookingId: first });
    expect(await row(id)).toMatchObject({
      status: 'void',
      metadata: { voidPurpose: 'appointment' },
    });
    expect(await Promise.all([first, second, otherDay].map(bookingStatus))).toEqual([
      'cancelled',
      'cancelled',
      'accepted', // another visit of the same sale: the person cancels this one only
    ]);
    expect(await onHand(w)).toBe(20);
    expect(await reserved(w)).toBe(1); // only the appointment that stands
    expect(
      await owner`select to_status from sched_booking_status_log where booking_id=${first}`,
    ).toHaveLength(1);
  });

  it('reserved stock is free after the void and the cancellation the agenda sends after it', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const booking = await book();
    const id = await charge([booking]);
    await from(w, id, 'appointment', { bookingId: booking });
    await cancelBooking(w.ctx, booking, { actor: w.actor }); // the agenda's own request
    expect(await bookingStatus(booking)).toBe('cancelled');
    expect([await onHand(w), await reserved(w)]).toEqual([20, 0]);
  });

  it('a void that only says it is for an appointment keeps the day limit', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const product = await sale(w);
    const done = await book();
    const completed = await charge([done]);
    await owner`update sched_bookings set status='completed' where id=${done}`;
    const live = await book();
    const scheduled = await charge([live]);
    for (const id of [product, completed, scheduled]) await old(id);
    for (const [id, bookingId] of [
      [product, live], // the appointment is real, and not of this sale
      [product, undefined],
      [completed, done],
      [scheduled, undefined], // the sale has one, and nobody said it is cancelled
      [scheduled, done],
    ] as const)
      await expect(from(w, id, 'appointment', { bookingId })).rejects.toMatchObject({
        code: 'void_too_old',
      });
    expect(await bookingStatus(live)).toBe('accepted');
    for (const id of [product, completed, scheduled])
      expect((await row(id)).status).toBe('submitted');
  });

  it('an unscheduled service does not exempt a sale, including a sale with a completed booking', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const booking = await book();
    const unscheduled = await charge([null]);
    const mixed = await charge([booking, null]);
    await owner`update sched_bookings set status='completed' where id=${booking}`;
    for (const [id, bookingId] of [
      [unscheduled, undefined],
      [mixed, booking],
    ] as const) {
      await old(id);
      await expect(from(w, id, 'appointment', { bookingId })).rejects.toMatchObject({
        code: 'void_too_old',
      });
      expect((await row(id)).status).toBe('submitted');
    }
  });

  it('an old missed visit can be voided from the agenda but not the sale page', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const bookingId = await book();
    const id = await charge([bookingId, null]);
    await setBookingStatus(w.ctx, bookingId, 'no_show', { actor: w.actor });
    await old(id);

    await refused(w, id, 'void_too_old');
    await expect(from(w, id, 'appointment', { bookingId })).rejects.toMatchObject({
      code: 'void_too_old',
    });
    expect((await row(id)).status).toBe('submitted');
    expect(await refunds(id)).toHaveLength(0);
    await from(w, id, 'appointment', { bookingId, preserveMissedVisit: true });

    expect(await row(id)).toMatchObject({
      status: 'void',
      voided_by: w.actor.id,
      metadata: { voidPurpose: 'appointment' },
    });
    expect(await bookingStatus(bookingId)).toBe('no_show');
    expect((await getTicket(w.ctx, id))?.lines.some((line) => line.bookingId === bookingId)).toBe(
      true,
    );
    expect(await refunds(id)).toHaveLength(1);
    expect(
      await owner`select to_status from sched_booking_status_log where booking_id=${bookingId}`,
    ).toEqual([{ to_status: 'no_show' }]);
  });

  it('a missed status elsewhere does not exempt mixed or ambiguous ticket links', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const visitId = randomUUID();
    const missed = await book(visitId);
    const completed = await book(visitId);
    const unrelated = await book();
    const mixedVisit = await charge([missed]);
    const unrelatedVisit = await charge([unrelated, completed]);
    const unbooked = await charge([null]);
    await owner`update sched_bookings set status='no_show' where id in (${missed}, ${unrelated})`;
    await owner`update sched_bookings set status='completed' where id=${completed}`;

    for (const [id, bookingId] of [
      [mixedVisit, missed],
      [mixedVisit, unrelated],
      [unrelatedVisit, unrelated],
      [unbooked, unrelated],
    ]) {
      await old(id);
      await expect(from(w, id, 'appointment', { bookingId })).rejects.toMatchObject({
        code: 'void_too_old',
      });
      await expect(
        from(w, id, 'appointment', { bookingId, preserveMissedVisit: true }),
      ).rejects.toMatchObject({ code: 'void_missed_visit_changed' });
      expect((await row(id)).status).toBe('submitted');
      expect(await refunds(id)).toHaveLength(0);
    }
    expect(await bookingStatus(completed)).toBe('completed');
  });

  it.each(['membership', 'ticket link'] as const)(
    'a competing %s edit refuses the confirmed missed void and rolls it back',
    async (edit) => {
      const w = await world();
      const { book, charge } = await agenda(w);
      const bookingId = await book();
      const sibling = await book();
      const id = await charge([bookingId]);
      await setBookingStatus(w.ctx, bookingId, 'no_show', { actor: w.actor });
      await setBookingStatus(w.ctx, sibling, 'no_show', { actor: w.actor });
      await old(id);
      const prior = await row(id);
      const stock = await onHand(w);
      const other = child.connect();
      connections.push(other);
      await other.begin(async (writer) => {
        if (edit === 'membership') {
          const groupId = randomUUID();
          await writer`update sched_bookings
            set metadata = jsonb_build_object('groupId', ${groupId}::text)
            where id in (${bookingId}, ${sibling})`;
        } else {
          await writer`update pos_ticket_lines set booking_id = null where ticket_id = ${id}`;
        }
        // The probe can see the old links/status through MVCC. The decisive
        // NOWAIT proof must refuse while the writer still holds its row locks.
        await expect(
          from(w, id, 'appointment', { bookingId, preserveMissedVisit: true }),
        ).rejects.toMatchObject({ code: 'void_missed_visit_changed' });
      });
      // Once the competing edit commits, the changed proof still refuses.
      await expect(
        from(w, id, 'appointment', { bookingId, preserveMissedVisit: true }),
      ).rejects.toMatchObject({ code: 'void_missed_visit_changed' });
      expect(await row(id)).toEqual(prior);
      expect(await refunds(id)).toHaveLength(0);
      expect(await onHand(w)).toBe(stock);
      expect(await bookingStatus(bookingId)).toBe('no_show');
      expect(
        await owner`select to_status from sched_booking_status_log where booking_id=${bookingId}`,
      ).toEqual([{ to_status: 'no_show' }]);
    },
  );

  it('the second sale of a cancelled visit retains proof after its paid line returns to the tray', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const booking = await book();
    const first = await charge([booking]);
    const second = await charge([null]);
    const unrelated = await charge([null]);
    await owner`update pos_ticket_lines set booking_id=${booking} where ticket_id=${second}`;
    for (const id of [first, second, unrelated]) await old(id);
    await from(w, first, 'appointment', { bookingId: booking });
    expect(await bookingStatus(booking)).toBe('cancelled');
    expect((await getTicket(w.ctx, second))?.lines[0].bookingId).toBeNull();
    expect((await getTicket(w.ctx, first))?.ticket.metadata).not.toHaveProperty(
      'voidAppointmentFollowups',
    );
    await expect(from(w, unrelated, 'appointment', { bookingId: booking })).rejects.toMatchObject({
      code: 'void_too_old',
    });
    await expect(from(w, second, 'appointment')).rejects.toMatchObject({ code: 'void_too_old' });
    await from(w, second, 'appointment', { bookingId: booking });
    expect((await row(second)).status).toBe('void');
  });

  it('when the appointment cannot be cancelled the sale stays, with its money and stock', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const booking = await book();
    const id = await charge([booking]);
    const before = await onHand(w);
    await owner.unsafe(
      `alter table sched_bookings add constraint void_fixture_stays check (org_id <> '${w.org}' or status <> 'cancelled') not valid`,
    );
    try {
      await expect(from(w, id, 'appointment', { bookingId: booking })).rejects.toThrow();
    } finally {
      await owner.unsafe('alter table sched_bookings drop constraint void_fixture_stays');
    }
    expect((await row(id)).status).toBe('submitted');
    expect(await bookingStatus(booking)).toBe('accepted');
    expect(await refunds(id)).toHaveLength(0);
    expect(await onHand(w)).toBe(before);
  });

  it('age exemptions never allow a future-dated sale to be voided', async () => {
    const w = await world();
    const { book, charge } = await agenda(w);
    const bookingId = await book();
    const appointment = await charge([bookingId]);
    const product = await sale(w);
    const future = new Date(Date.now() + 86_400_000).toISOString();
    for (const id of [appointment, product])
      await owner`update pos_tickets set submitted_at=${future} where id=${id}`;
    await expect(from(w, appointment, 'appointment', { bookingId })).rejects.toMatchObject({
      code: 'void_future_sale',
    });
    await expect(from(w, product, 'recharge')).rejects.toMatchObject({ code: 'void_future_sale' });
    expect(await bookingStatus(bookingId)).toBe('accepted');
  });

  it('a product change has no day limit, is recorded as one, and needs a product to change', async () => {
    const w = await world();
    const { charge } = await agenda(w);
    const id = await sale(w);
    await old(id);
    await from(w, id, 'recharge');
    expect(await row(id)).toMatchObject({ status: 'void', metadata: { voidPurpose: 'recharge' } });
    const service = await charge([null]);
    await old(service);
    await expect(from(w, service, 'recharge')).rejects.toMatchObject({ code: 'void_too_old' });
  });

  it.each(['till', 'appointment', 'recharge'] as const)(
    'the money and record rules hold for %s, whatever it sends',
    async (purpose) => {
      const w = await world();
      const { book, charge } = await agenda(w);
      const booking = purpose === 'appointment' ? await book() : undefined;
      const make = () => (booking ? charge([booking]) : sale(w));
      const id = await make();
      const attempt = (over: object = {}) =>
        voidTicket(w.ctx, id, w.actor, { purpose, refund: 'cash', bookingId: booking, ...over });
      const revision = await seen(w, id);
      for (const paymentsRevision of [undefined, '0'.repeat(64)])
        await expect(attempt({ paymentsRevision })).rejects.toMatchObject({
          code: 'payments_changed',
        });
      const send = () => attempt({ paymentsRevision: revision });

      for (const [status, code] of [
        ['accepted', 'emitted'],
        ['pending', 'emission_pending'],
      ] as const) {
        const document = await one(owner`insert into pos_emissions
          (org_id,ticket_id,doc_type,serie,correlativo,environment,status)
          values (${w.org},${id},'03','B001',1,'prod',${status}) returning id`);
        await expect(send()).rejects.toMatchObject({ code });
        await owner`delete from pos_emissions where id=${String(document.id)}`;
      }

      const grant = await packageOf(w, id);
      await owner`insert into pos_package_redemptions(org_id,grant_id,booking_id)
        values (${w.org},${grant},${randomUUID()})`;
      await expect(send()).rejects.toMatchObject({ code: 'package_in_use' });
      await owner`delete from pos_package_redemptions where grant_id=${grant}`;
      await owner`delete from pos_package_grants where id=${grant}`;

      await owner`update pos_tickets set invoice_provider_ref='FIXTURE-1' where id=${id}`;
      await expect(send()).rejects.toMatchObject({ code: 'reconciled' });
      await owner`update pos_tickets set invoice_provider_ref=null where id=${id}`;

      await owner`insert into pos_period_locks(org_id,period,locked_by)
        select ${w.org}, to_char(submitted_at at time zone 'America/Lima','YYYY-MM'), ${w.profile}
        from pos_tickets where id=${id}`;
      await expect(send()).rejects.toMatchObject({ code: 'period_locked' });
      await owner`delete from pos_period_locks where org_id=${w.org}`;

      expect((await row(id)).status).toBe('submitted');
      if (booking) expect(await bookingStatus(booking)).toBe('accepted');
      expect(await refunds(id)).toHaveLength(0);
      await send();
      expect((await row(id)).status).toBe('void');
    },
  );
});
