import { randomUUID } from 'node:crypto';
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
  openShift,
  submitTicket,
  updatePosSettings,
  voidTicket,
} from './pos.service';
import { addLedgerEntry, createPlan, creditBalance } from './pos-accounts.service';
import { getSaleVoid } from './pos/sale-void';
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
const fromPage = (w: World, id: string, refund: Refund = 'cash', reason = 'Charged by mistake') =>
  voidTicket(w.ctx, id, w.actor, { salePage: true, reason, refund });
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
        voidTicket(w.ctx, id, w.actor, { salePage: true, reason }),
      ).rejects.toMatchObject({ code: 'void_reason_required' });
    await expect(fromPage(w, id, 'cash', 'x'.repeat(301))).rejects.toMatchObject({
      code: 'void_reason_too_long',
    });
    expect((await row(id)).status).toBe('submitted');
    await fromPage(w, id, 'cash', 'x'.repeat(300));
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
    for (const status of ['accepted', 'pending']) {
      const id = await sale(w);
      await emission(id, 'prod', status);
      await refused(w, id, 'emitted', 'none');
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
      creditMismatch: false,
      money: [],
    });
    await refused(w, id, 'credit_returns', 'credit');
    await fromPage(w, id, 'none'); // what the page sends: nothing came in from outside
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(150);
  });

  it('a sale paid partly with store credit gives the credit back once and the cash from the till', async () => {
    const w = await world();
    await topUp(w, 40);
    const id = await sale(w, [
      { method: 'credit', amount: 40 },
      { method: 'cash', amount: 60 },
    ]);
    await refused(w, id, 'credit_returns', 'credit');
    await fromPage(w, id, 'cash');
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(40);
    expect((await refunds(id)).filter((r) => r.method === 'cash').map((r) => r.amount)).toEqual([
      -60,
    ]);
  });

  it('a payment method changed away from store credit allows only a void without refund', async () => {
    const w = await world();
    await topUp(w, 100);
    const id = await sale(w, [{ method: 'credit', amount: 100 }]);
    const payment = await one(owner`select id from pos_payments where ticket_id=${id}`);
    await changePaymentMethod(w.ctx, id, String(payment.id), {
      method: 'cash',
      reason: 'Fixture',
      actor: w.actor,
      canCorrectClosed: true,
    });
    await refused(w, id, 'credit_mismatch', 'cash');
    await refused(w, id, 'credit_mismatch', 'credit');
    await fromPage(w, id, 'none');
    expect(await creditBalance(w.ctx, { partyId: w.party })).toBe(100);
    expect(await refunds(id)).toHaveLength(0);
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
      voidTicket(otherCtx, id, second, { salePage: true, reason: 'Second', refund: 'cash' }),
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

  it('refuses a sale whose package was already used', async () => {
    const w = await world();
    const id = await sale(w);
    const line = await one(owner`select id from pos_ticket_lines where ticket_id=${id}`);
    const grant = await one(owner`insert into pos_package_grants
      (org_id,party_id,source_ticket_id,source_line_id,package_product_id,service_product_id,sessions_total)
      values (${w.org},${w.party},${id},${String(line.id)},${w.product},${w.product},3) returning id`);
    await owner`insert into pos_package_redemptions(org_id,grant_id,booking_id)
      values (${w.org},${String(grant.id)},${randomUUID()})`;
    await refused(w, id, 'package_in_use');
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

  it('the other screens keep voiding as before: no reason asked, no day limit', async () => {
    const w = await world();
    await updatePosSettings(w.ctx, { voidWindowDays: 0 });
    const id = await sale(w);
    await owner`update pos_tickets set submitted_at='2026-01-05T15:00:00Z' where id=${id}`;
    await voidTicket(w.ctx, id, w.actor, { refund: 'cash' });
    const stored = await row(id);
    expect(stored.status).toBe('void');
    expect((stored.metadata as { voidReason?: string } | null)?.voidReason).toBeUndefined();
  });
});
