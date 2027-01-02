import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';

const boundary = vi.hoisted(() => ({
  db: vi.fn(),
  interrupt: false,
  rejectStock: false,
  failEvent: false,
  refusePosting: false,
  refuseCancel: false,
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
    cancelEntryInTx: (...args: Parameters<typeof actual.cancelEntryInTx>) => {
      if (boundary.refuseCancel)
        throw new actual.StockError('fixture cancellation refusal', 'period_locked');
      return actual.cancelEntryInTx(...args);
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
vi.mock('./modules.service', async (original) => ({
  ...(await original<typeof import('./modules.service')>()),
  isModuleEnabled: async (_ctx: unknown, module: string) =>
    module !== 'stock' || !boundary.stockDisabled,
}));
// The scheduled route: its other sweeps and job families have no part here.
vi.mock('./inbox/evaluate', () => ({ evaluateInboxRules: async () => [] }));
vi.mock('./doors-followup.service', () => ({ runDoorFollowUps: async () => ({}) }));
vi.mock('./stale-sends.service', () => ({ reapStaleSends: async () => ({}) }));
vi.mock('./booking-lifecycle-clock.service', () => ({ runBookingLifecycleClock: async () => [] }));
vi.mock('./groupchat.service', () => ({}));
vi.mock('./brains.service', () => ({}));
vi.mock('./brain-corpus-jobs.service', () => ({}));
vi.mock('./brain-business-corpus-jobs.service', () => ({}));
vi.mock('./finance-statements.service', () => ({}));
vi.mock('$env/dynamic/private', () => ({ env: { ...process.env, CRON_SECRET: 'fixture' } }));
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
  getTicket,
  voidTicket,
} from './pos.service';
import { createPlan, getPlan } from './pos-accounts.service';
import { reconcileOrdersToInvoices, setOrderStatus } from './sales.service';
import {
  advanceJob,
  registerJobHandler,
  RetryableJobError,
  type BgJob,
  type JobExecution,
} from './bg-runtime';
import { advanceStockWork } from './stock-work-jobs.service';
import { setModuleEnabled } from './modules.service';
import { GET as scheduledRun } from '../../routes/api/jobs/tick/+server';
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
afterEach(async () => {
  // Every context opens its own connection; the server accepts about a hundred.
  const finished = connections.filter((connection) => connection !== owner);
  connections.splice(0, connections.length, ...connections.filter((c) => c === owner));
  await Promise.all(finished.map((connection) => connection.end({ timeout: 5 })));
});
beforeEach(() => {
  boundary.interrupt = false;
  boundary.stockDisabled = false;
  boundary.rejectStock = false;
  boundary.failEvent = false;
  boundary.refusePosting = false;
  boundary.refuseCancel = false;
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
describe.skipIf(Boolean(childDatabase))('till and sales balances', () => {
  async function client(org: string) {
    const partyId = randomUUID();
    const crmContactId = randomUUID();
    await owner`insert into parties(id,org_id,name) values (${partyId},${org},'Fixture client')`;
    await owner`insert into crm_contacts(id,org_id,party_id,display_name)
      values (${crmContactId},${org},${partyId},'Fixture client')`;
    return { partyId, crmContactId };
  }

  it('caps combined installment lines and serializes competing payments while replaying the winning ticket', async () => {
    const w = await world();
    boundary.stockDisabled = true;
    const { partyId } = await client(w.org);
    const actor = { id: w.profile, name: null };
    const plan = await createPlan(w.ctx, {
      client: { partyId },
      title: 'Fixture',
      totalAmount: 100,
    });
    await openShift(w.ctx, { openingFloat: {}, actor });
    const { paymentPolicyRevision } = await getPosSettings(w.ctx);
    const payment = (amounts: number[]) => ({
      actor,
      partyId,
      paymentPolicyRevision,
      ticketId: randomUUID(),
      lines: amounts.map((unitPrice) => ({
        kind: 'service' as const,
        description: 'Installment',
        qty: 1,
        unitPrice,
        planId: plan.id,
      })),
      payments: [{ method: 'cash', amount: amounts.reduce((sum, amount) => sum + amount, 0) }],
    });
    await submitTicket(w.ctx, payment([40]));
    await expect(submitTicket(w.ctx, payment([30, 31]))).rejects.toMatchObject({
      code: 'plan_overpayment',
    });
    const attempt = payment([60]);
    const retry = context(w.org, w.profile);
    const distinct = payment([60]);
    const [first, same, other] = await Promise.allSettled([
      submitTicket(w.ctx, attempt),
      submitTicket(retry, attempt),
      submitTicket(context(w.org, w.profile), distinct),
    ]);
    const winners = [first, same, other].flatMap((r) =>
      r.status === 'fulfilled' ? [r.value] : [],
    );
    expect(new Set(winners.map((r) => r.ticket.id)).size).toBe(1);
    if (other.status === 'fulfilled') {
      expect(first.status).toBe('rejected');
      expect(same.status).toBe('rejected');
      await expect(submitTicket(retry, distinct)).resolves.toMatchObject({ replayed: true });
    } else {
      expect(first.status).toBe('fulfilled');
      expect(same.status).toBe('fulfilled');
      expect(winners.filter((r) => r.replayed)).toHaveLength(1);
    }
    expect(await getPlan(w.ctx, plan.id)).toMatchObject({
      remaining: 0,
      plan: { status: 'settled' },
    });
    expect(
      await owner`select amount::text from pos_payments where org_id=${w.org} order by amount`,
    ).toEqual([{ amount: '40.00' }, { amount: '60.00' }]);
  });

  it('takes an installment once when two tabs charge the same part', async () => {
    const w = await world();
    boundary.stockDisabled = true;
    const { partyId } = await client(w.org);
    const actor = { id: w.profile, name: null };
    const plan = await createPlan(w.ctx, {
      client: { partyId },
      title: 'Fixture',
      totalAmount: 180,
    });
    await openShift(w.ctx, { openingFloat: {}, actor });
    const { paymentPolicyRevision } = await getPosSettings(w.ctx);
    const part = (planRemaining: number) => ({
      actor,
      partyId,
      paymentPolicyRevision,
      ticketId: randomUUID(),
      lines: [
        {
          kind: 'service' as const,
          description: 'Installment',
          qty: 1,
          unitPrice: 60,
          planId: plan.id,
          planRemaining,
        },
      ],
      payments: [{ method: 'cash', amount: 60 }],
    });
    const tabs = [part(180), part(180)];
    const results = await Promise.allSettled([
      submitTicket(w.ctx, tabs[0]),
      submitTicket(context(w.org, w.profile), tabs[1]),
    ]);
    expect(
      results.flatMap((r) =>
        r.status === 'rejected' ? [(r.reason as { code?: string }).code] : [],
      ),
    ).toEqual(['plan_balance_changed']);
    expect(await getPlan(w.ctx, plan.id)).toMatchObject({ remaining: 120 });
    // The charge that won still answers a repeat, although the balance moved on.
    const winner = tabs[results.findIndex((r) => r.status === 'fulfilled')]!;
    await expect(submitTicket(w.ctx, winner)).resolves.toMatchObject({ replayed: true });
    // The next part, added after the first one, is a payment of its own.
    await submitTicket(w.ctx, part(120));
    expect(await getPlan(w.ctx, plan.id)).toMatchObject({ remaining: 60 });
    expect(await owner`select amount::text from pos_payments where org_id=${w.org}`).toEqual([
      { amount: '60.00' },
      { amount: '60.00' },
    ]);
  });

  it('checks the client before linking a plan and accepts a contact alias for the same party', async () => {
    const w = await world();
    const a = await client(w.org);
    const b = await client(w.org);
    const visit = await booking(w);
    await owner`update sched_bookings set crm_contact_id=${a.crmContactId} where id=${visit.id}`;
    const plan = { bookingId: visit.id, title: 'Fixture', totalAmount: 100 };
    await expect(createPlan(w.ctx, { ...plan, client: b })).rejects.toMatchObject({
      code: 'booking_other_client',
    });
    expect(await owner`select id from pos_payment_plans where org_id=${w.org}`).toHaveLength(0);
    const linked = await createPlan(w.ctx, { ...plan, client: { partyId: a.partyId } });
    expect(await owner`select payment_plan_id from sched_bookings where id=${visit.id}`).toEqual([
      { payment_plan_id: linked.id },
    ]);
    const otherVisit = await createBooking(w.ctx, {
      eventTypeId: w.eventType,
      start: new Date('2030-01-07T16:00:00Z'),
      forceResourceId: w.resource,
      overrideConflicts: true,
      attendeeName: 'Fixture',
      partyId: b.partyId,
      paymentPlanId: linked.id,
    });
    expect(otherVisit.paymentPlanId).toBeNull();
  });

  it('links an identified client’s plan to a walk-in visit', async () => {
    const w = await world();
    const b = await client(w.org);
    const walkIn = await booking(w);
    expect(walkIn).toMatchObject({ partyId: null, crmContactId: null });
    const pending = createPlan(w.ctx, {
      bookingId: walkIn.id,
      title: 'Fixture',
      totalAmount: 100,
      client: b,
    });
    await expect(pending).resolves.toMatchObject({ bookingId: walkIn.id });
    const walkInPlan = await pending;
    expect(await owner`select payment_plan_id from sched_bookings where id=${walkIn.id}`).toEqual([
      { payment_plan_id: walkInPlan.id },
    ]);
  });

  it('unlinks a plan when its appointment moves to another client', async () => {
    const w = await world();
    const a = await client(w.org);
    const b = await client(w.org);
    const visit = await booking(w);
    await owner`update sched_bookings set party_id=${a.partyId} where id=${visit.id}`;
    const plan = await createPlan(w.ctx, {
      bookingId: visit.id,
      title: 'Fixture',
      totalAmount: 100,
      client: a,
    });
    const links = () => owner`select b.payment_plan_id, p.booking_id from sched_bookings b
      join pos_payment_plans p on p.id=${plan.id} where b.id=${visit.id}`;
    const linked = [{ payment_plan_id: plan.id, booking_id: visit.id }];
    await patchBooking(w.ctx, visit.id, { crmContactId: a.crmContactId });
    expect(await links()).toEqual(linked);
    await patchBooking(w.ctx, visit.id, { partyId: b.partyId, crmContactId: null });
    expect(await links()).toEqual([{ payment_plan_id: null, booking_id: null }]);
  });

  it('rolls back bookings funded by a grant for another client or service', async () => {
    const w = await world();
    boundary.stockDisabled = true;
    const a = await client(w.org);
    const b = await client(w.org);
    const actor = { id: w.profile, name: null };
    const shift = await openShift(w.ctx, { openingFloat: {}, actor });
    const [{ id: sourceTicket }] =
      await owner`insert into pos_tickets (org_id, shift_id, status, currency, subtotal, total)
      values (${w.org}, ${shift.id}, 'submitted', 'PEN', 1, 1) returning id`;
    const [{ id: sourceLine }] = await owner`insert into pos_ticket_lines
      (org_id, ticket_id, kind, description, qty, unit_price, total)
      values (${w.org}, ${sourceTicket}, 'product', 'Fixture', 1, 1, 1) returning id`;
    const wrongProduct = randomUUID();
    await owner`insert into fin_products(id,org_id,code,name,unit_price,kind)
      values (${wrongProduct},${w.org},'OTHER','Another service',1,'product')`;
    const grant = async (productId: string) => {
      const [row] = await owner`insert into pos_package_grants
        (org_id, party_id, source_ticket_id, source_line_id, package_product_id, service_product_id, sessions_total)
        values (${w.org}, ${a.partyId}, ${sourceTicket}, ${sourceLine}, ${w.product}, ${productId}, 2)
        returning id`;
      return String(row!.id);
    };
    const wrongGrant = await grant(wrongProduct);
    const rightGrant = await grant(w.product);
    const bookWith = (packageGrantId: string, crmContactId: string) =>
      createBooking(w.ctx, {
        eventTypeId: w.eventType,
        start: new Date('2030-01-07T15:00:00Z'),
        forceResourceId: w.resource,
        overrideConflicts: true,
        attendeeName: 'Fixture',
        crmContactId,
        packageGrantId,
      });
    await expect(bookWith(rightGrant, b.crmContactId)).rejects.toMatchObject({
      code: 'package_booking_mismatch',
    });
    await expect(bookWith(wrongGrant, a.crmContactId)).rejects.toMatchObject({
      code: 'package_booking_mismatch',
    });
    expect(await owner`select id from sched_bookings where org_id=${w.org}`).toHaveLength(0);
    expect(await owner`select id from pos_package_redemptions where org_id=${w.org}`).toHaveLength(
      0,
    );
    const visit = await bookWith(rightGrant, a.crmContactId);
    expect(
      await owner`select grant_id from pos_package_redemptions where booking_id=${visit.id}`,
    ).toEqual([{ grant_id: rightGrant }]);

    // POS knows the party, but Agenda needs to create a phone contact for this visit.
    // The stock fixture does not apply the CRM doors migration.
    await owner`alter table crm_contacts add column if not exists first_touch jsonb`;
    await owner`update crm_contacts set party_id=null where id=${a.crmContactId}`;
    const phoneBooking = createBooking(w.ctx, {
      eventTypeId: w.eventType,
      start: new Date('2030-01-07T16:00:00Z'),
      forceResourceId: w.resource,
      overrideConflicts: true,
      attendeeName: 'Fixture',
      attendeePhone: '900000321',
      partyId: a.partyId,
      packageGrantId: rightGrant,
    });
    await expect(phoneBooking).resolves.toMatchObject({ partyId: a.partyId });
    const phoneVisit = await phoneBooking;
    expect(phoneVisit.crmContactId).toBeTruthy();
    expect(
      await owner`select party_id from crm_contacts where id=${phoneVisit.crmContactId}`,
    ).toEqual([{ party_id: null }]);
    expect(
      await owner`select grant_id from pos_package_redemptions where booking_id=${phoneVisit.id}`,
    ).toEqual([{ grant_id: rightGrant }]);
  });

  /** One client with orders and invoices; an invoice's reference is its key. Dates are Lima noon. */
  async function invoiceWorld(
    orders: Record<string, { at: string; total?: number | null; status?: string }>,
    invoices: [ref: string, at: string, provider?: string, status?: string][],
  ) {
    const w = await world();
    const { partyId } = await client(w.org);
    const [{ id: clientId }] =
      await owner`insert into fin_clients(org_id,party_id,provider,provider_ref)
      values(${w.org},${partyId},'susii','test-client') returning id`;
    const instant = (at: string) => (at.includes('T') ? at : `${at}T12:00:00-05:00`);
    const ids: Record<string, string> = {};
    for (const [name, order] of Object.entries(orders)) {
      ids[name] = randomUUID();
      await owner`insert into sales_orders(id,org_id,party_id,created_at,total,status) values
        (${ids[name]},${w.org},${partyId},${instant(order.at)},
         ${order.total === undefined ? 100 : order.total},${order.status ?? 'confirmed'})`;
    }
    for (const [ref, at, provider = 'susii', status = 'paid'] of invoices)
      await owner`insert into fin_invoices(org_id,client_id,provider,provider_ref,issued_at,total,status)
        values (${w.org},${clientId},${provider},${ref},${instant(at)},100,${status})`;
    const sync = async () => {
      await Promise.all([
        reconcileOrdersToInvoices(w.ctx),
        reconcileOrdersToInvoices(context(w.org, w.profile)),
      ]);
      const rows =
        await owner`select id,status,invoice_provider_ref ref from sales_orders where org_id=${w.org}`;
      return Object.fromEntries(
        Object.entries(ids).map(([name, id]) => {
          const row = rows.find((r) => r.id === id)!;
          return [name, row.ref ?? row.status];
        }),
      );
    };
    return { w, ids, sync };
  }

  it('gives one invoice to the closest of two orders and changes nothing on a repeat', async () => {
    const { w, sync } = await invoiceWorld(
      { early: { at: '2026-12-01' }, late: { at: '2026-12-20' } },
      [['INV-20', '2026-12-20']],
    );
    expect(await sync()).toEqual({ early: 'confirmed', late: 'INV-20' });
    const before = await owner`select * from sales_orders where org_id=${w.org} order by id`;
    expect(await sync()).toEqual({ early: 'confirmed', late: 'INV-20' });
    expect(await owner`select * from sales_orders where org_id=${w.org} order by id`).toEqual(
      before,
    );
  });

  it.each([
    ['earlier', ['INV-01', 'INV-20']],
    ['later', ['INV-20', 'INV-01']],
  ] as const)('gives two orders their own invoice, %s one read first', async (_, refs) => {
    const { sync } = await invoiceWorld(
      { early: { at: '2026-12-01' }, late: { at: '2026-12-20' } },
      refs.map((ref) => [ref, `2026-12-${ref.slice(-2)}`]),
    );
    expect(await sync()).toEqual({ early: 'INV-01', late: 'INV-20' });
  });

  it('counts calendar days and gives an equal distance to the older order', async () => {
    // Hours differ, but both orders and the invoice fall on the same Lima day.
    const { sync } = await invoiceWorld(
      {
        near: { at: '2026-12-10T20:00:00-05:00' },
        older: { at: '2026-12-10T08:00:00-05:00' },
      },
      [['INV-10', '2026-12-10T21:00:00-05:00']],
    );
    expect(await sync()).toEqual({ near: 'confirmed', older: 'INV-10' });
  });

  it('reads a SUNAT invoice date as that calendar day', async () => {
    const { sync } = await invoiceWorld(
      { before: { at: '2026-12-09' }, same: { at: '2026-12-10' } },
      [['SIRE-10', '2026-12-10T00:00:00Z', 'sunat-sire']],
    );
    expect(await sync()).toEqual({ before: 'confirmed', same: 'SIRE-10' });
  });

  it('gives an evening order its SUNAT invoice of the same day', async () => {
    const { sync } = await invoiceWorld(
      { older: { at: '2026-12-01' }, evening: { at: '2026-12-10T20:00:00-05:00' } },
      [['SIRE-10', '2026-12-10T00:00:00Z', 'sunat-sire']],
    );
    expect(await sync()).toEqual({ older: 'confirmed', evening: 'SIRE-10' });
  });

  it('leaves voided invoices out of matching', async () => {
    const { sync } = await invoiceWorld(
      { older: { at: '2026-12-01' }, billed: { at: '2026-12-10' } },
      [
        ['INV-VOID', '2026-12-10', 'susii', 'void'],
        ['INV-NEW', '2026-12-10'],
      ],
    );
    expect(await sync()).toEqual({ older: 'confirmed', billed: 'INV-NEW' });
  });

  it('puts an order with a fitting price before a closer one without a price', async () => {
    const { sync } = await invoiceWorld(
      { priced: { at: '2026-12-10' }, unpriced: { at: '2026-12-12', total: null } },
      [['INV-12', '2026-12-12']],
    );
    expect(await sync()).toEqual({ priced: 'INV-12', unpriced: 'confirmed' });
  });

  it('lets an order invoiced by hand use up its invoice on every later sync', async () => {
    const { w, ids, sync } = await invoiceWorld(
      { early: { at: '2026-12-01' }, late: { at: '2026-12-20' } },
      [],
    );
    await setOrderStatus(w.ctx, ids.late, 'invoiced');
    expect(await sync()).toEqual({ early: 'confirmed', late: 'invoiced' });
    await owner`insert into fin_invoices(org_id,client_id,provider,provider_ref,issued_at,total)
      select ${w.org},id,'susii','INV-20','2026-12-20T12:00:00-05:00',100 from fin_clients where org_id=${w.org}`;
    expect(await sync()).toEqual({ early: 'confirmed', late: 'invoiced' });
    expect(await sync()).toEqual({ early: 'confirmed', late: 'invoiced' });
  });

  it('does not mark a reopened order again with the invoice staff rejected', async () => {
    const { w, ids, sync } = await invoiceWorld(
      { early: { at: '2026-12-01' }, late: { at: '2026-12-20' } },
      [['INV-20', '2026-12-20']],
    );
    await sync();
    await setOrderStatus(w.ctx, ids.late, 'confirmed');
    await sync();
    // The invoice stays reserved by the reopened order, so neither order takes it.
    expect(
      await owner`select status from sales_orders where org_id=${w.org} group by status`,
    ).toEqual([{ status: 'confirmed' }]);
  });

  it('matches a new invoice to an order reopened with an old reference', async () => {
    const w = await world();
    const { partyId } = await client(w.org);
    const [{ id: clientId }] =
      await owner`insert into fin_clients(org_id,party_id,provider,provider_ref)
      values(${w.org},${partyId},'susii','test-client') returning id`;
    const reopenedId = randomUUID();
    await owner`insert into sales_orders(id,org_id,party_id,total,status,invoice_provider_ref)
      values (gen_random_uuid(),${w.org},${partyId},100,'invoiced','old-invoice'),
        (${reopenedId},${w.org},${partyId},100,'invoiced','old-invoice')`;
    await setOrderStatus(w.ctx, reopenedId, 'confirmed');
    await owner`insert into fin_invoices(org_id,client_id,provider,provider_ref,issued_at,total)
      values (${w.org},${clientId},'susii','correct-invoice',now(),100)`;
    await Promise.all([
      reconcileOrdersToInvoices(w.ctx),
      reconcileOrdersToInvoices(context(w.org, w.profile)),
    ]);
    expect(
      await owner`select status,invoice_provider_ref from sales_orders where org_id=${w.org}
      order by invoice_provider_ref`,
    ).toEqual([
      { status: 'invoiced', invoice_provider_ref: 'correct-invoice' },
      { status: 'invoiced', invoice_provider_ref: 'old-invoice' },
    ]);
  });
});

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

  it('Stock Off settles an already recorded booking release once and cancels only its own prospective work', async () => {
    const w = await world();
    const other = await world();
    const committed = await booking(w);
    boundary.interrupt = true;
    await setBookingStatus(w.ctx, committed.id, 'cancelled');
    const prospective = await booking(w);
    const neighbor = await booking(other);
    const releaseJob = await currentJob(w.org, committed.id);
    const prospectiveJob = await currentJob(w.org, prospective.id);
    const neighborJob = await currentJob(other.org, neighbor.id);
    const [count] =
      await owner`insert into stk_counts(org_id,human_id,warehouse_id,counted_at,created_by)
      values(${w.org},'FIXTURE-COUNT',${w.wh},now(),${w.profile}) returning id`;
    await owner`insert into stk_count_lines(org_id,count_id,item_id,warehouse_id,counted_qty,system_qty)
      values(${w.org},${count!.id},${w.item},${w.wh},19,20)`;

    await setModuleEnabled(w.ctx, 'stock', false);
    const acceptedWhileOff = await booking(w);
    expect(
      await owner`select job_id from stock_work_intents where org_id=${w.org} and source_id=${acceptedWhileOff.id}`,
    ).toEqual([]);
    await Promise.all([
      recover(releaseJob, context(w.org, w.profile)),
      recover(releaseJob, context(w.org, w.profile)),
    ]);
    expect(await recover(releaseJob)).toBe(false);
    expect(
      await owner`select status from stk_accruals where org_id=${w.org} and source_id=${committed.id}`,
    ).toEqual([{ status: 'released' }]);
    expect(await owner`select status,error from bg_jobs where id=${prospectiveJob}`).toEqual([
      { status: 'cancelled', error: 'module_disabled' },
    ]);
    expect(await recover(neighborJob)).toBe(true);
    await setModuleEnabled(w.ctx, 'stock', true);
    expect(await recover(prospectiveJob)).toBe(false);
    boundary.interrupt = true;
    const fresh = await booking(w);
    expect(await recover(await currentJob(w.org, fresh.id))).toBe(true);
    expect(
      await owner`select source_id from stk_accruals where org_id=${w.org} and source_id=${prospective.id}`,
    ).toEqual([]);
    expect(
      await owner`select c.status,l.counted_qty::int as counted from stk_counts c join stk_count_lines l on l.count_id=c.id
      where c.org_id=${w.org} and c.id=${count!.id}`,
    ).toEqual([{ status: 'draft', counted: 19 }]);
  });

  it('Stock Off fences a prospective worker that already owns the job row through restore', async () => {
    const w = await world();
    boundary.interrupt = true;
    const row = await booking(w);
    const id = await currentJob(w.org, row.id);
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    registerJobHandler({
      type: 'booking_stock',
      advance: async (job, execution) => {
        await execution.withOwnership(async () => {
          reached.resolve();
          await resume.promise;
        });
        return advanceStockWork(job, execution);
      },
    });
    const running = recover(id, context(w.org, w.profile));
    try {
      await reached.promise;
      const switchContext = context(w.org, w.profile);
      await setModuleEnabled(switchContext, 'stock', false);
      await setModuleEnabled(switchContext, 'stock', true);
    } finally {
      resume.resolve();
      await running;
    }
    expect(await owner`select status,error from bg_jobs where id=${id}`).toEqual([
      { status: 'cancelled', error: 'module_disabled' },
    ]);
    expect(
      await owner`select id from stk_accruals where org_id=${w.org} and source_id=${row.id}`,
    ).toEqual([]);
  });

  it('admits Stock work while another transaction holds the Stock write lock', async () => {
    const w = await world();
    const holder = context(w.org, w.profile);
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = withOrgCore(holder, async (tx) => {
      await lockStockWrite(tx, holder);
      held.resolve();
      await release.promise;
    });
    holding.catch(held.reject);
    try {
      await held.promise;
      boundary.interrupt = true;
      const row = await booking(w);
      expect(
        await owner`select state from stock_work_intents where org_id=${w.org} and source_id=${row.id}`,
      ).toEqual([{ state: 'pending' }]);
    } finally {
      release.resolve();
      await holding;
    }
  }, 20_000);

  it('Stock Off blocks a recorded release whose booking is live again', async () => {
    const w = await world();
    const row = await booking(w);
    const [before] = await owner`select status from sched_bookings where id=${row.id}`;
    boundary.interrupt = true;
    await setBookingStatus(w.ctx, row.id, 'cancelled');
    const id = await currentJob(w.org, row.id);
    await setModuleEnabled(w.ctx, 'stock', false);
    await owner`update sched_bookings set status=${before!.status} where id=${row.id}`;
    await recover(id);
    expect(
      await owner`select state,error from stock_work_intents where org_id=${w.org} and source_id=${row.id}`,
    ).toEqual([{ state: 'blocked', error: 'stock_obligation_source_changed' }]);
    expect(
      await owner`select status from stk_accruals where org_id=${w.org} and source_id=${row.id}`,
    ).toEqual([{ status: 'open' }]);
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
    // A stale advisory read of the switch is still On. Transactional admission owns the decision.
    await booking(w);
    await openShift(w.ctx, { openingFloat: {}, actor: { id: w.profile, name: null } });
    const settings = await getPosSettings(w.ctx);
    const input = {
      ticketId: randomUUID(),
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
    const result = await submitTicket(w.ctx, input);
    expect(result.stockWarning).toBeNull();
    await owner`update app_modules set enabled=true where org_id=${w.org} and module_id='stock'`;
    expect((await submitTicket(w.ctx, input)).replayed).toBe(true);
    expect(await owner`select id from sched_bookings where org_id=${w.org}`).toHaveLength(1);
    expect(await owner`select id from pos_payments where org_id=${w.org}`).toHaveLength(1);
    expect(
      await owner`select id from stk_entries where org_id=${w.org} and type='issue'`,
    ).toHaveLength(0);
    expect(await owner`select id from stk_accruals where org_id=${w.org}`).toHaveLength(0);
    expect(await owner`select id from bg_jobs where tenant_id=${w.org}`).toHaveLength(0);
    expect(
      await owner`select source_id from stock_work_intents where org_id=${w.org}`,
    ).toHaveLength(0);
  });

  it('the manual retry posts the stock of a sale accepted while Stock was off, once a person asks', async () => {
    const w = await world();
    await owner`insert into app_modules(org_id,module_id,enabled) values(${w.org},'stock',false)`;
    await openShift(w.ctx, { openingFloat: {}, actor: { id: w.profile, name: null } });
    const settings = await getPosSettings(w.ctx);
    const actor = { id: w.profile, name: null };
    const { ticket } = await submitTicket(w.ctx, {
      ticketId: randomUUID(),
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
      actor,
    });
    await owner`update app_modules set enabled=true where org_id=${w.org} and module_id='stock'`;
    // Nothing posts by itself after the switch.
    expect(
      await owner`select id from stk_entries where org_id=${w.org} and type='issue'`,
    ).toHaveLength(0);
    const posted = await postTicketStock(w.ctx, ticket.id, actor);
    expect(posted.entryId).toBeTruthy();
    expect((await postTicketStock(w.ctx, ticket.id, actor)).entryId).toBe(posted.entryId);
    expect(
      await owner`select id from stk_entries where org_id=${w.org} and type='issue'`,
    ).toHaveLength(1);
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

  /** One sale of one unit of the fixture item, charged and ready to void. */
  async function sale(w: Awaited<ReturnType<typeof world>>) {
    const actor = { id: w.profile, name: null };
    await openShift(w.ctx, { openingFloat: {}, actor });
    const { paymentPolicyRevision } = await getPosSettings(w.ctx);
    const input = {
      ticketId: randomUUID(),
      paymentPolicyRevision,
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
      actor,
    };
    return {
      id: input.ticketId,
      charge: () => submitTicket(w.ctx, input),
      undo: (ctx = w.ctx, refund: 'none' | 'cash' = 'none') =>
        voidTicket(ctx, input.ticketId, actor, { refund }),
    };
  }
  const work = (org: string) =>
    owner`select state,error from stock_work_intents where org_id=${org} and source='pos'`;
  const onHand = async (org: string) =>
    Number((await owner`select sum(qty_delta) as qty from stk_ledger where org_id=${org}`)[0]!.qty);
  const closed = [{ state: 'superseded', error: null }];

  it('Stock Off posts a committed sale once after an interrupted and reclaimed attempt', async () => {
    const w = await world();
    const s = await sale(w);
    boundary.interrupt = true;
    await s.charge();
    const id = await currentJob(w.org, s.id);
    expect(await onHand(w.org)).toBe(20);
    await active.run(fallback, () => advanceJob(id));
    expect(await owner`select status,attempts from bg_jobs where id=${id}`).toEqual([
      { status: 'running', attempts: 1 },
    ]);
    await owner`update bg_jobs set lease_until=0 where id=${id}`;
    await setModuleEnabled(w.ctx, 'stock', false);
    boundary.rejectStock = false;
    await expect(postTicketStock(w.ctx, s.id, { id: w.profile, name: null })).rejects.toMatchObject(
      { code: 'module_disabled' },
    );
    await Promise.all([
      recover(id, context(w.org, w.profile)),
      recover(id, context(w.org, w.profile)),
    ]);
    expect(await onHand(w.org)).toBe(19);
    expect(await work(w.org)).toEqual([{ state: 'settled', error: null }]);
    await setModuleEnabled(w.ctx, 'stock', true);
    expect(await recover(id)).toBe(false);
    expect(await onHand(w.org)).toBe(19);
  });

  it('voiding a sale whose stock was refused closes its stock work', async () => {
    const w = await world(),
      s = await sale(w);
    boundary.refusePosting = true;
    await s.charge();
    expect(await work(w.org)).toEqual([{ state: 'blocked', error: 'negative_stock' }]);
    boundary.refusePosting = false;
    expect((await s.undo()).status).toBe('void');
    expect(await work(w.org)).toEqual(closed);
    await recover(await currentJob(w.org, s.id));
    expect(await work(w.org)).toEqual(closed);
    expect(await onHand(w.org)).toBe(20);
  });

  it('voiding a sale that posted part of its stock closes its work once that part is returned', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await owner`update stock_work_intents set state='blocked',error='negative_stock' where org_id=${w.org}`;
    expect(await onHand(w.org)).toBe(19);
    await s.undo();
    expect(await onHand(w.org)).toBe(20);
    expect(await work(w.org)).toEqual(closed);
  });

  it('voiding keeps the stock work open while the issue of the sale is still posted', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await owner`update stock_work_intents set state='blocked',error='negative_stock' where org_id=${w.org}`;
    boundary.refuseCancel = true;
    expect((await s.undo()).stockWarning).toMatchObject({ code: 'void_stock_failed' });
    expect(await onHand(w.org)).toBe(19);
    expect(await work(w.org)).toEqual([{ state: 'blocked', error: 'negative_stock' }]);
  });

  it('voiding closes the work after it returns an issue the sale did not name', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await owner`update pos_tickets set stock_entry_id=null where org_id=${w.org}`;
    await owner`update stock_work_intents set state='blocked',error='negative_stock' where org_id=${w.org}`;
    await s.undo();
    expect(await onHand(w.org)).toBe(20);
    expect(await work(w.org)).toEqual(closed);
  });

  describe('the scheduled run', () => {
    // The run is global: only the jobs a case makes may be waiting.
    beforeEach(async () => {
      await owner`update bg_jobs set status='done' where status in ('queued','running')`;
    });
    const tick = async (ctx?: CoreCtx, query = '') => {
      const url = `http://hub.test/api/jobs/tick${query}`;
      const request = new Request(url, { headers: { authorization: 'Bearer fixture' } });
      const run = () => scheduledRun({ request } as never) as Promise<Response>;
      return (await active.run(ctx?.db ?? fallback, run)).json();
    };
    const recovers = () => {
      boundary.interrupt = false;
      boundary.rejectStock = false;
    };
    const jobOf = async (id: string) =>
      (
        await owner`select status,attempts,lease_generation,updated_at from bg_jobs where id=${id}`
      )[0];
    const others = () =>
      owner`select id,status,attempts,lease_generation,lease_until,updated_at,error from bg_jobs
        where type='brain_corpus_conversations' and status<>'done' order by id`;
    /** 25 older jobs of another type, five of them left running by a dead worker. */
    async function olderJobs(org: string) {
      await owner`insert into bg_jobs(id,tenant_id,type,status,lease_until,created_at,updated_at)
        select 'older-' || gen_random_uuid(), ${org}, 'brain_corpus_conversations',
          case when n<=5 then 'running' else 'queued' end, case when n<=5 then 1 end, n, n
        from generate_series(1,25) n`;
    }

    it('finishes a sale whose stock step failed, once, also when two runs overlap', async () => {
      const w = await world(),
        s = await sale(w);
      boundary.interrupt = true;
      await s.charge();
      recovers();
      expect(await onHand(w.org)).toBe(20);
      const runs = await Promise.all([
        tick(context(w.org, w.profile)),
        tick(context(w.org, w.profile)),
      ]);
      expect(runs.map((run) => run.advanced).sort()).toEqual([0, 1]);
      expect(runs.map((run) => run.error)).toEqual([undefined, undefined]);
      expect(await work(w.org)).toEqual([{ state: 'settled', error: null }]);
      expect(await onHand(w.org)).toBe(19);
      expect(await tick()).toMatchObject({ advanced: 0 });
      expect(await onHand(w.org)).toBe(19);
    });

    it('ends leftover jobs of settled, replaced and missing work without moving stock', async () => {
      const w = await world(),
        settled = await sale(w);
      await settled.charge();
      const row = await booking(w),
        replaced = await currentJob(w.org, row.id);
      await setBookingStatus(w.ctx, row.id, 'cancelled');
      expect(await currentJob(w.org, row.id)).not.toBe(replaced);
      const lost = await booking(w),
        missing = await currentJob(w.org, lost.id);
      await owner`delete from stock_work_intents where org_id=${w.org} and source_id=${lost.id}`;
      const jobs = [await currentJob(w.org, settled.id), replaced, missing];
      for (const id of jobs) expect(await jobOf(id)).toMatchObject({ status: 'queued' });
      const stock = () => owner`select
        (select json_agg(l order by l.id) from stk_ledger l where org_id=${w.org}) as ledger,
        (select json_agg(a order by a.id) from stk_accruals a where org_id=${w.org}) as accruals,
        (select json_agg(b) from stk_bins b where org_id=${w.org}) as bins,
        (select json_agg(e order by e.id) from stk_entries e where org_id=${w.org}) as entries`;
      const before = await stock();
      const result = await tick();
      expect(result.advanced).toBe(4);
      expect(result).not.toHaveProperty('error');
      for (const id of jobs) expect(await jobOf(id)).toMatchObject({ status: 'done' });
      expect(await stock()).toEqual(before);
    });

    it('reaches a stock job behind 25 older jobs of another type and leaves those alone', async () => {
      const w = await world(),
        s = await sale(w);
      const advance = vi.fn(async () => ({ done: true }));
      registerJobHandler({ type: 'brain_corpus_conversations', advance });
      await olderJobs(w.org);
      const before = await others();
      expect(before).toHaveLength(25);
      boundary.interrupt = true;
      await s.charge();
      recovers();
      expect(await tick()).toMatchObject({ advanced: 1 });
      expect(await onHand(w.org)).toBe(19);
      expect(await others()).toEqual(before);
      expect(advance).not.toHaveBeenCalled();
      // The opt-in call still takes every type, oldest first, 20 at a time.
      expect(await tick(undefined, '?jobs=1')).toMatchObject({ advanced: 20 });
      expect(advance).toHaveBeenCalledTimes(20);
      expect(await others()).toHaveLength(5);
    });

    it('reports a failed stock job, and finishes it in a later run', async () => {
      const w = await world(),
        s = await sale(w);
      boundary.interrupt = true;
      await s.charge();
      const id = await currentJob(w.org, s.id);
      // The database is still in trouble during the first run.
      expect(await tick()).toMatchObject({ advanced: 1, failed: 1, error: 'stock_jobs_failed' });
      expect(await jobOf(id)).toMatchObject({ status: 'running', attempts: 1 });
      expect(await onHand(w.org)).toBe(20);
      recovers();
      await owner`update bg_jobs set lease_until=0 where id=${id}`;
      expect(await tick()).not.toHaveProperty('error');
      expect(await onHand(w.org)).toBe(19);
    });

    it('reports work that a stock rule refuses, and leaves it for a person', async () => {
      const w = await world(),
        s = await sale(w);
      boundary.interrupt = true;
      await s.charge();
      recovers();
      boundary.refusePosting = true;
      expect(await tick()).toMatchObject({ advanced: 1, failed: 1, error: 'stock_jobs_failed' });
      expect(await work(w.org)).toEqual([{ state: 'blocked', error: 'negative_stock' }]);
      expect(await onHand(w.org)).toBe(20);
    });
  });

  it('voiding a sale before its stock job runs leaves nothing for the job to do', async () => {
    const w = await world(),
      s = await sale(w);
    boundary.interrupt = true;
    await s.charge();
    boundary.interrupt = boundary.rejectStock = false;
    expect(await work(w.org)).toEqual([{ state: 'pending', error: null }]);
    const id = await currentJob(w.org, s.id);
    await Promise.all([s.undo(), recover(id, context(w.org, w.profile))]);
    await recover(id);
    expect(await onHand(w.org)).toBe(20);
    expect((await work(w.org))[0]!.state).not.toMatch(/pending|blocked/);
  });

  const psql = (file: string, ...variables: string[]) =>
    execFileSync(
      'psql',
      ['-X', '-At', '-v', 'ON_ERROR_STOP=1', ...variables.flatMap((v) => ['-v', v]), '-f', file],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          PGHOST: String(owner.options.host[0]),
          PGPORT: String(owner.options.port[0]),
          PGUSER: owner.options.user,
          PGPASSWORD: String(owner.options.pass ?? ''),
          PGDATABASE: owner.options.database,
        },
      },
    );
  /** What the operator list says about each row of one organization. */
  const listed = (org: string) =>
    Object.fromEntries(
      psql('scripts/ops/unfinished-stock-work.list.sql')
        .split('\n')
        .filter((line) => line.startsWith(org))
        .map((line) => [line.split('|')[2], line.split('|').at(-1)!.split(':')[0]]),
    );

  it('the operator files list every stuck row and close only voided sales with no posted stock', async () => {
    const w = await world();
    const voided = await sale(w);
    await voided.charge();
    await voided.undo();
    const live = randomUUID(),
      gone = randomUUID();
    await booking(w, live);
    const [visit] =
      await owner`select id from sched_bookings where org_id=${w.org} and uid=${live}`;
    await owner`update stock_work_intents set state='pending' where org_id=${w.org}`;
    await owner`update bg_jobs set status='done' where id=${await currentJob(w.org, String(visit!.id))}`;
    await owner`insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload,state)
      values (${w.org},'pos',${gone},${randomUUID()},'gone','{}','blocked')`;
    const list = () => listed(w.org);
    const before = {
      [voided.id]: 'voided_sale',
      [String(visit!.id)]: 'job_ended',
      [gone]: 'source_missing',
    };
    expect(list()).toEqual(before);
    const repair = (finish: string) =>
      psql('scripts/ops/unfinished-stock-work.repair.sql', `org=${w.org}`, `finish=${finish}`);
    expect(repair('rollback')).toContain(`${voided.id}|superseded`);
    expect(list()).toEqual(before);
    repair('commit');
    expect(list()).toEqual({ [String(visit!.id)]: 'job_ended', [gone]: 'source_missing' });
    expect(repair('commit')).not.toContain('superseded');
    expect(await onHand(w.org)).toBe(20);
  });

  const blockWork = (org: string) =>
    owner`update stock_work_intents set state='blocked',error='negative_stock' where org_id=${org}`;
  /** What has to agree: the sale, its money, its stock and its stock work. */
  const books = async (org: string) => ({
    ticket: (await owner`select status from pos_tickets where org_id=${org}`)[0]!.status,
    paid: Number(
      (await owner`select sum(amount) as sum from pos_payments where org_id=${org}`)[0]!.sum,
    ),
    stock: await onHand(org),
    bin: Number((await owner`select sum(qty) as qty from stk_bins where org_id=${org}`)[0]!.qty),
    work: await work(org),
  });
  const stuck = [{ state: 'blocked', error: 'negative_stock' }];
  const charged = { ticket: 'submitted', paid: 1, stock: 19, bin: 19, work: stuck };
  const undone = { ticket: 'void', paid: 0, stock: 20, bin: 20, work: closed };

  it.each([
    ['the stock reversal', 'insert on stk_ledger', ''],
    ['the audit of the reversal', 'insert on doc_audit_log', ''],
    ['the refund', 'insert on pos_payments', ''],
    ['the void of the sale', 'update on pos_tickets', ''],
    ['the closing of its stock work', 'update on stock_work_intents', ''],
    ['the commit', 'update on pos_tickets', 'deferrable initially deferred'],
  ])(
    'a void that fails at %s changes nothing, and succeeds when sent again',
    async (_, on, when) => {
      const w = await world(),
        s = await sale(w);
      await s.charge();
      await blockWork(w.org);
      expect(await books(w.org)).toEqual(charged);
      await owner.unsafe(`create function fixture_fail_void() returns trigger language plpgsql as $$
        begin raise exception 'fixture void failure'; end $$;
      create ${when && 'constraint '}trigger fixture_fail_void after ${on} ${when}
        for each row execute function fixture_fail_void()`);
      try {
        await expect(s.undo(w.ctx, 'cash')).rejects.toThrow();
        expect(await books(w.org)).toEqual(charged);
      } finally {
        await owner.unsafe('drop function fixture_fail_void() cascade');
      }
      expect((await s.undo(w.ctx, 'cash')).status).toBe('void');
      expect(await books(w.org)).toEqual(undone);
    },
  );

  it('a void with client credit and a payment that never arrived settles stock and money together, or not at all', async () => {
    const w = await world(),
      s = await sale(w),
      party = randomUUID();
    await s.charge(); // 1 in cash; 1 of client credit and 1 by Plin are added below
    await blockWork(w.org);
    await owner`insert into parties(id,org_id,name) values (${party},${w.org},'Fixture client')`;
    await owner`update pos_tickets set party_id=${party},subtotal=3,total=3 where id=${s.id}`;
    await owner`insert into pos_payments(org_id,ticket_id,shift_id,method,amount)
      select org_id,ticket_id,shift_id,m,1 from pos_payments, unnest(array['credit','plin']) m where ticket_id=${s.id}`;
    await owner`insert into pos_client_ledger(org_id,party_id,kind,amount,currency,ticket_id)
      values (${w.org},${party},'topup',5,'PEN',null),(${w.org},${party},'redemption',-1,'PEN',${s.id})`;
    const [plin] =
      await owner`select id from pos_payments where ticket_id=${s.id} and method='plin'`;
    const state = async () => ({
      ...(await books(w.org)),
      credit: Number(
        (await owner`select sum(amount) as sum from pos_client_ledger where org_id=${w.org}`)[0]!
          .sum,
      ),
      marked: (
        await owner`select method from pos_payments where org_id=${w.org} and metadata ? 'neverArrived'`
      ).map((p) => p.method),
    });
    const before = { ...charged, paid: 3, credit: 4, marked: [] };
    expect(await state()).toEqual(before);
    const undo = () =>
      voidTicket(
        w.ctx,
        s.id,
        { id: w.profile, name: null },
        { refund: 'credit', neverArrived: [String(plin!.id)] },
      );
    for (const on of [
      'update on pos_payments', // the mark
      'insert on pos_client_ledger', // the spent credit comes back
      "insert on pos_client_ledger for each row when (new.kind = 'refund')", // the new credit
      'update on stock_work_intents',
    ]) {
      await owner.unsafe(`create function fixture_fail_void() returns trigger language plpgsql as $$
          begin raise exception 'fixture void failure'; end $$;
        create trigger fixture_fail_void after ${on.includes('for each') ? on : `${on} for each row`}
          execute function fixture_fail_void()`);
      try {
        await expect(undo(), on).rejects.toThrow();
      } finally {
        await owner.unsafe('drop function fixture_fail_void() cascade');
      }
      expect(await state(), on).toEqual(before);
    }
    expect((await undo()).stockWarning).toBeNull();
    // 1 of credit comes back and the cash becomes 1 more; the Plin payment becomes nothing.
    const after = { ...undone, paid: 3, credit: 6, marked: ['plin'] };
    expect(await state()).toEqual(after);
    await expect(undo()).rejects.toMatchObject({ code: 'already_void' });
    expect(await state()).toEqual(after);
    for (const id of [s.id, s.id.toUpperCase()])
      expect((await getTicket(w.ctx, id))?.moneyReturned, id).toBe(true);
  });

  it('a void that finds its stock work busy changes nothing, and succeeds when sent again', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await blockWork(w.org);
    const hold = await owner.reserve();
    await hold`begin`;
    await hold`select source_id from stock_work_intents where org_id=${w.org} for update`;
    try {
      await expect(s.undo(w.ctx, 'cash')).rejects.toThrow();
    } finally {
      await hold`rollback`;
      hold.release();
    }
    expect(await books(w.org)).toEqual(charged);
    await s.undo(w.ctx, 'cash');
    expect(await books(w.org)).toEqual(undone);
  }, 20_000);

  it('a second void changes neither stock nor money nor the closed work', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await blockWork(w.org);
    await s.undo(w.ctx, 'cash');
    await expect(s.undo(w.ctx, 'cash')).rejects.toMatchObject({ code: 'already_void' });
    expect(await books(w.org)).toEqual(undone);
  });

  it('voiding keeps the work open when a cancelled issue returned only half', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await blockWork(w.org);
    const [issue] = await owner`select id from stk_entries where org_id=${w.org} and type='issue'`;
    await owner`insert into stk_ledger(org_id,entry_id,item_id,warehouse_id,qty_delta,qty_after,valuation_rate,value_delta)
      values (${w.org},${issue!.id},${w.item},${w.wh},0.5,19.5,1,0.5)`;
    await owner`update stk_entries set status='cancelled' where id=${issue!.id}`;
    expect((await s.undo()).status).toBe('void');
    expect(await onHand(w.org)).toBe(19.5);
    expect(await work(w.org)).toEqual(stuck);
    expect(listed(w.org)[s.id]).toBe('voided_sale_partly_back');
  });

  it('a waiting job does not close the work of a voided sale whose stock is still out', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    const id = await currentJob(w.org, s.id);
    await owner`update stock_work_intents set state='pending',error=null where org_id=${w.org}`;
    await owner`update bg_jobs set status='queued',lease_until=0 where id=${id}`;
    boundary.refuseCancel = true;
    expect((await s.undo()).stockWarning).toMatchObject({ code: 'void_stock_failed' });
    boundary.refuseCancel = false;
    // Blocked by the void itself: a worker of an earlier version closes any row it finds pending.
    const out = [{ state: 'blocked', error: 'void_stock_out' }];
    expect(await work(w.org)).toEqual(out);
    await recover(id);
    expect(await onHand(w.org)).toBe(19);
    expect(await work(w.org)).toEqual(out);
    expect(listed(w.org)[s.id]).toBe('voided_sale_stock_out');
    // Voided by an earlier version, which left the row pending: this worker does not close it either.
    await owner`update stock_work_intents set state='pending',error=null where org_id=${w.org}`;
    await owner`update bg_jobs set status='queued',lease_until=0 where id=${id}`;
    await recover(id);
    expect(await work(w.org)).toEqual(out);
  });

  /** The form a posting or a cancel leaves behind when a later count already holds the movement. */
  const countSkip = (
    w: Awaited<ReturnType<typeof world>>,
    entryId: string,
    qty: number,
    phase: 'submit' | 'cancel',
  ) =>
    owner.begin(async (tx) => {
      await tx`select set_config('app.current_profile_id',${w.profile},true)`;
      const [count] =
        await tx`insert into stk_counts(org_id,human_id,warehouse_id,counted_at,created_by)
        values (${w.org},'COUNT-1',${w.wh},now(),${w.profile}) returning id`;
      const [line] =
        await tx`insert into stk_count_lines(org_id,count_id,item_id,warehouse_id,counted_qty,system_qty)
        values (${w.org},${count!.id},${w.item},${w.wh},19,19) returning id`;
      await tx`update stk_counts set status='locked',locked_by=${w.profile},locked_at=now() where id=${count!.id}`;
      await tx`insert into stk_checkpoint_skips(org_id,count_line_id,entry_id,item_id,warehouse_id,qty_delta,phase,physical_at)
        values (${w.org},${line!.id},${entryId},${w.item},${w.wh},${qty},${phase},now())`;
    });

  it.each([
    [1, 'closes the work: the count accounts for all of it', closed],
    [0.5, 'keeps the work open: the count accounts for half of it', stuck],
  ])('a cancelled issue of which a locked count absorbed %s %s', async (qty, _, expected) => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await blockWork(w.org);
    const [issue] = await owner`select id from stk_entries where org_id=${w.org} and type='issue'`;
    await countSkip(w, issue!.id, qty, 'cancel');
    await owner`update stk_entries set status='cancelled' where id=${issue!.id}`;
    await s.undo();
    expect(await onHand(w.org)).toBe(19);
    expect(await work(w.org)).toEqual(expected);
  });

  /** Holds the stock lock while a void waits for it, changes something, commits, and returns the refusal. */
  async function voidBehind(
    w: Awaited<ReturnType<typeof world>>,
    s: Awaited<ReturnType<typeof sale>>,
    change: (tx: postgres.ReservedSql) => Promise<unknown>,
  ) {
    const hold = await owner.reserve();
    try {
      await hold`begin`;
      await hold`select pg_advisory_xact_lock(hashtextextended('minion:stock-write:v1:'||${w.org}::text,0))`;
      const refusal = s.undo(context(w.org, w.profile), 'cash').then(
        () => null,
        (e: unknown) => e as { code: string; message: string },
      );
      await vi.waitFor(async () => {
        const [row] = await hold`select count(*)::int as n from pg_locks
          where locktype='advisory' and not granted
            and database=(select oid from pg_database where datname=current_database())`;
        expect(row!.n).toBeGreaterThan(0);
      });
      await change(hold);
      await hold`commit`;
      return await refusal;
    } finally {
      await hold`rollback`;
      hold.release();
    }
  }

  it('a void that waited for stock is refused when its month closed meanwhile', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await blockWork(w.org);
    const refusal = await voidBehind(
      w,
      s,
      (tx) => tx`insert into pos_period_locks(org_id,period,locked_by)
        select org_id,to_char(submitted_at at time zone 'America/Lima','YYYY-MM'),${w.profile}
        from pos_tickets where id=${s.id}`,
    );
    expect(refusal).toMatchObject({
      code: 'period_locked',
      message: 'Periodo cerrado por contabilidad',
    });
    expect(await books(w.org)).toEqual(charged);
  });

  it('a void that waited for stock is refused when its sale was invoiced meanwhile', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await blockWork(w.org);
    const refusal = await voidBehind(
      w,
      s,
      (tx) => tx`update pos_tickets set invoice_provider_ref='INV-1' where id=${s.id}`,
    );
    expect(refusal).toMatchObject({ code: 'reconciled' });
    expect(await books(w.org)).toEqual(charged);
  });

  it.each([
    ['no movement at all', 'delete from stk_ledger where entry_id=$1'],
    [
      'no movement for one of its lines',
      `insert into stk_entry_lines(org_id,entry_id,item_id,qty,from_warehouse_id,line_no)
      select org_id,entry_id,item_id,2,from_warehouse_id,1 from stk_entry_lines where entry_id=$1`,
    ],
    ['no lines to compare with', 'delete from stk_entry_lines where entry_id=$1'],
  ])('voiding keeps the work open when a cancelled issue has %s', async (_, damage) => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await blockWork(w.org);
    const [issue] = await owner`select id from stk_entries where org_id=${w.org} and type='issue'`;
    // Returned in full, so only the damage below keeps the row open.
    await owner`insert into stk_ledger(org_id,entry_id,item_id,warehouse_id,qty_delta,qty_after,valuation_rate,value_delta)
      values (${w.org},${issue!.id},${w.item},${w.wh},1,20,1,1)`;
    await owner`update stk_entries set status='cancelled' where id=${issue!.id}`;
    await owner.unsafe(damage, [issue!.id]);
    expect((await s.undo()).status).toBe('void');
    expect(await work(w.org)).toEqual(stuck);
    expect(listed(w.org)[s.id]).toBe('voided_sale_no_evidence');
  });

  it('voiding closes the work of an issue that a locked count absorbed when it posted', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await blockWork(w.org);
    const [issue] = await owner`select id from stk_entries where org_id=${w.org} and type='issue'`;
    await countSkip(w, issue!.id, -1, 'submit');
    await owner`delete from stk_ledger where entry_id=${issue!.id}`;
    await owner`update stk_entries set status='cancelled' where id=${issue!.id}`;
    await s.undo();
    expect(await work(w.org)).toEqual(closed);
  });

  it('a sale posted before stock work was recorded still voids and returns its stock', async () => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await owner`delete from stock_work_intents where org_id=${w.org}`;
    const result = await s.undo(w.ctx, 'cash');
    expect(result.stockWarning).toBeNull();
    expect(await books(w.org)).toEqual({ ...undone, work: [] });
  });

  it.each([
    ['returned stock closes its work', false, undone],
    [
      'refused stock keeps its work open',
      true,
      {
        ...charged,
        ticket: 'void',
        paid: 0,
        work: [{ state: 'blocked', error: 'void_stock_out' }],
      },
    ],
  ])('a void sent with the sale id in uppercase: %s', async (_, refused, expected) => {
    const w = await world(),
      s = await sale(w);
    await s.charge();
    await owner`update stock_work_intents set state='pending',error=null where org_id=${w.org}`;
    boundary.refuseCancel = refused;
    await voidTicket(w.ctx, s.id.toUpperCase(), { id: w.profile, name: null }, { refund: 'cash' });
    expect(await books(w.org)).toEqual(expected);
  });

  it('the functions that decide on returned stock run for the app, not for the API roles', async () => {
    const roles = ['anon', 'authenticated', 'service_role', 'app_ledger'];
    const migration = readFileSync(
      'supabase/migrations/20261226010000_stock_work_intents_sale_check.sql',
      'utf8',
    );
    let allowed: unknown[] = [];
    // Production grants every new function to the API roles by default, so the migration runs here under that default.
    await owner
      .begin(async (tx) => {
        await tx.unsafe(`drop function if exists public.pos_sale_stock_is_back_v1(text, text);
          drop function if exists public.pos_sale_stock_state_v1(text, text);
          alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
        await tx.unsafe(migration);
        const rows = await tx`select p.proname as name, r.rolname as role from pg_proc p, pg_roles r
          where p.pronamespace='public'::regnamespace and p.proname like 'pos_sale_stock%'
            and r.rolname in ${tx(roles)} and has_function_privilege(r.oid, p.oid, 'EXECUTE')
          order by 1,2`;
        allowed = [...rows];
        throw new Error('undo');
      })
      .catch((e: Error) => expect(e.message).toBe('undo'));
    expect(allowed).toEqual([
      { name: 'pos_sale_stock_is_back_v1', role: 'app_ledger' },
      { name: 'pos_sale_stock_state_v1', role: 'app_ledger' },
    ]);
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

  it('rounds a crumb down for a forced sale too: what is flagged is what left', async () => {
    const w = await till(1.99999999995);
    const input = await cart(w, [{ qty: 3 }]);
    expect((await submitTicket(w.ctx, input)).stockWarning?.items).toMatchObject([
      { requested: 3, deducted: 1.9999 },
    ]);
    expect((await moved(w, input.ticketId)).map(([qty]) => qty)).toEqual([-1.9999]);
    expect(await onHand(w)).toBeGreaterThanOrEqual(0);
  });

  it('refuses an ordinary sale a crumb above the shelf', async () => {
    const w = await till(1.99999999995);
    const left = await onHand(w);
    expect(left).toBeLessThan(2);
    await expect(submitTicket(w.ctx, await cart(w, [{ qty: 2 }], false))).rejects.toMatchObject({
      code: 'insufficient_stock',
    });
    expect(await onHand(w)).toBe(left);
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

  it('keeps its stock work open until it is voided, which returns what left and closes it', async () => {
    const w = await till(2);
    const input = await cart(w, [{ qty: 3 }]);
    await submitTicket(w.ctx, input);
    await receive(w, 5);
    await postTicketStock(w.ctx, input.ticketId, input.actor);
    const work = () => owner`select state,error from stock_work_intents where org_id=${w.org}`;
    expect(await work()).toEqual([{ state: 'blocked', error: 'negative_stock' }]);
    expect((await voidTicket(w.ctx, input.ticketId, input.actor)).stockWarning).toBeNull();
    expect(await onHand(w)).toBe(7);
    expect(await work()).toEqual([{ state: 'superseded', error: null }]);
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
