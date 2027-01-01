import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const access = vi.hoisted(() => ({ stock: true }));
// Cache layers are network clients; the native fixture has none.
vi.mock('@minion-stack/cache', () => ({
  cached: (_key: unknown, _opts: unknown, fn: () => unknown) => fn(),
  keys: { hub: () => 'k' },
  tags: { tenantDomain: () => [] },
  invalidateTags: async () => undefined,
}));
// Route boundary: authentication and capability resolution are the route's existing gates,
// exercised by their own tests. Each call carries its own CoreCtx (= its own PG backend).
vi.mock('$server/auth/authorize', () => ({ requireAuth: () => ({ id: 'u1' }) }));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async (locals: { ctx: unknown }) => locals.ctx,
}));
vi.mock('$server/auth/scheduling-read', () => ({
  requireSchedulingRead: async (locals: { ctx: unknown }) => locals.ctx,
}));
vi.mock('../../routes/api/gateway/_shared/action-auth', () => ({
  requireAssistantCapability: async (locals: { ctx: { profileId: string } }) => ({
    ctx: locals.ctx,
    principalId: locals.ctx.profileId,
    capabilities: { can: () => access.stock },
  }),
  agentActor: async (id: string) => ({ id, name: 'Agent' }),
}));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/rbac.service', () => ({
  hasOrgCapability: async () => access.stock,
  shouldMaskSensitive: async () => false,
}));

import type { CoreCtx } from '$server/auth/core-ctx';
import { cancelEntry, createEntry, submitEntry } from './stock.service';
import { accrueConsumption } from './stock-accruals.service';
import { postTicketStock, voidTicket } from './pos.service';
import { plainQty } from './stock-shortage';
import * as scheduling from '../../routes/api/scheduling/bookings/[id]/complete/+server';
import * as pos from '../../routes/api/pos/appointments/[id]/complete/+server';
import * as shortages from '../../routes/api/stock/shortages/[bookingId]/+server';
import * as gateway from '../../routes/api/gateway/actions/booking-complete/+server';
import * as bookingRoute from '../../routes/api/scheduling/bookings/[id]/+server';
import * as listRoute from '../../routes/api/scheduling/bookings/+server';
import * as notesRoute from '../../routes/api/scheduling/bookings/[id]/notes/+server';
import {
  bookAndLinkTicketLine,
  linkTicketLineToBooking,
  queryAssistantBookings,
} from './scheduling-bookings.service';
import * as groupRoute from '../../routes/api/scheduling/bookings/[id]/group/+server';
import {
  openCompletionNativeChild,
  type CompletionNativeChild,
} from './booking-completion.native-setup';

/**
 * Completion freshness: an appointment shown as service A, corrected to
 * service B (booking + open reservation) before or while an old dialog posts A's rows. Real
 * routes, real services, real PostgreSQL; a second backend plays the correction writer.
 */
type Route = {
  GET?: (e: never) => Promise<Response>;
  POST: (e: never) => Promise<Response>;
  DELETE?: (e: never) => Promise<Response>;
};

let child: CompletionNativeChild;
let owner: postgres.Sql;
const clients: postgres.Sql[] = [];

beforeAll(async () => {
  child = await openCompletionNativeChild();
  owner = child.owner;
}, 240_000);

// The owned cluster admits at most six connections: release each test's backends.
afterEach(async () => {
  access.stock = true;
  await Promise.all(clients.splice(0).map((c) => c.end({ timeout: 5 }).catch(() => undefined)));
});

afterAll(async () => {
  await child?.close();
});

function ctxFor(org: string, profile: string): CoreCtx {
  const client = child.connect();
  clients.push(client);
  return { db: drizzle(client) as unknown as CoreCtx['db'], tenantId: org, profileId: profile };
}

const actor = (id: string) => ({ id, name: 'Fixture' });

async function world(opts: { plain?: boolean } = {}) {
  const org = randomUUID();
  await owner`insert into public.organizations(id,name) values (${org}, ${'cmp-' + org.slice(0, 6)})`;
  const boss = randomUUID();
  await owner`insert into auth.users(id,email) values (${boss}, ${boss + '@cmp.test'})`;
  await owner`insert into public.profiles(id,email) values (${boss}, ${boss + '@cmp.test'})`;
  await owner`insert into public.organization_members(organization_id,profile_id,role) values (${org}, ${boss}, 'owner')`;
  const one = async (q: Promise<{ id: string }[]>) => String((await q)[0]!.id);
  const wh = await one(
    owner`insert into public.stk_warehouses(org_id,name,is_default) values (${org},'W',true) returning id`,
  );
  const item = (code: string) =>
    one(
      owner`insert into public.stk_items(org_id,code,name) values (${org},${code},${code}) returning id`,
    );
  const [A, B] = [await item('A'), await item('B')];
  const product = (code: string) =>
    one(
      owner`insert into public.fin_products(org_id,code,name,unit_price,kind) values (${org},${code},${code},1150,'product') returning id`,
    );
  const [PA, PB] = [await product('PA'), await product('PB')];
  await owner`insert into public.stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${org},${PA},${A},1),(${org},${PB},${B},1)`;
  const type = (slug: string) =>
    one(
      owner`insert into public.sched_event_types(org_id,slug,title,length) values (${org},${slug},${slug},15) returning id`,
    );
  const [TA, TB] = [await type('lips-a'), await type('lips-b')];
  const resource = await one(
    owner`insert into public.sched_resources(org_id,name) values (${org},'Room') returning id`,
  );
  const ctx = ctxFor(org, boss);
  for (const it of [A, B]) {
    const e = await createEntry(
      ctx,
      { type: 'receipt', lines: [{ itemId: it, qty: 5, rate: 10, toWarehouseId: wh }] },
      actor(boss),
    );
    await submitEntry(ctx, e.id, actor(boss));
  }
  const booking = await one(
    owner`insert into public.sched_bookings(org_id,uid,event_type_id,resource_id,start_time,end_time,status,title,product_id)
      values (${org}, ${randomUUID()}, ${TA}, ${resource}, now() - interval '1 hour', now() - interval '45 minutes', 'accepted', 'Lips A', ${opts.plain ? null : PA})
      returning id`,
  );
  // `plain`: a service with nothing to confirm (no product, no reservation).
  if (!opts.plain)
    await accrueConsumption(ctx, { source: 'booking', sourceId: booking, finProductId: PA });
  return { org, boss, ctx, wh, A, B, PA, PB, TB, booking };
}
type World = Awaited<ReturnType<typeof world>>;

/** The correction writer on its own backend: stock gate + booking row lock, then booking and
 *  open reservation change together. `hold` keeps it uncommitted until released. */
async function correctToB(w: World, hold?: Promise<void>, locked?: () => void) {
  await owner.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended('minion:stock-write:v1:' || ${w.org.toLowerCase()}::text, 0))`;
    await tx`select id from public.sched_bookings where id = ${w.booking} for update`;
    await tx`update public.sched_bookings set event_type_id = ${w.TB}, product_id = ${w.PB}, title = 'Lips B', updated_at = now() where id = ${w.booking}`;
    await tx`delete from public.stk_accruals where source = 'booking' and source_id = ${w.booking} and status = 'open'`;
    await tx`insert into public.stk_accruals(org_id,source,source_id,fin_product_id,item_id,warehouse_id,qty_consumption,qty,status)
      values (${w.org},'booking',${w.booking},${w.PB},${w.B},${w.wh},1,1,'open')`;
    locked?.();
    await hold;
  });
}

function event(
  w: World,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  body?: unknown,
  ctx: CoreCtx = w.ctx,
  query = '',
) {
  return {
    locals: { user: { id: 'u1', displayName: 'Staff' }, ctx },
    url: new URL(`http://hub.test/complete${query}`),
    params: { id: w.booking },
    request: new Request('http://hub.test/complete', {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
  } as never;
}

/** What the dialog shows: the route preview when it exists (null on a build without one). */
async function preview(w: World, route: Route = scheduling as Route, after: string[] = []) {
  if (!route.GET) return null;
  const query = after.length ? `?after=${after.join(',')}` : '';
  const res = await route.GET(event(w, 'GET', undefined, w.ctx, query));
  expect(res.status).toBe(200);
  return (await res.json()) as {
    completionRevision: string;
    productId: string;
    noRecipe: boolean;
    accruals: { itemId: string; qty: number; qtyConsumption: number }[];
    sold: { units: number; usedElsewhere: Record<string, number> } | null;
  };
}

const linesFrom = (p: Awaited<ReturnType<typeof preview>>, fallbackItem: string) =>
  (p?.accruals.length ? p.accruals : [{ itemId: fallbackItem, qtyConsumption: 1 }]).map((a) => ({
    itemId: a.itemId,
    qty: a.qtyConsumption,
    qtyConsumption: a.qtyConsumption,
  }));

async function facts(w: World) {
  const [b] =
    await owner`select status, product_id from public.sched_bookings where id = ${w.booking}`;
  const [log] =
    await owner`select count(*)::int as n from public.sched_booking_status_log where booking_id = ${w.booking} and to_status = 'completed'`;
  const entries = await owner`select id, status from public.stk_entries
    where org_id = ${w.org} and metadata->>'source' = 'booking' and metadata->>'sourceId' = ${w.booking}`;
  const ledger = await owner`select l.item_id, l.qty_delta::float8 as qty from public.stk_ledger l
    join public.stk_entries e on e.id = l.entry_id
    where e.org_id = ${w.org} and e.metadata->>'sourceId' = ${w.booking}`;
  const open = await owner`select item_id from public.stk_accruals
    where source = 'booking' and source_id = ${w.booking} and status = 'open'`;
  return {
    status: String(b!.status),
    productId: String(b!.product_id),
    completedLogs: Number(log!.n),
    entries: entries.map((e) => String(e.status)),
    ledger: ledger.map((l) => [String(l.item_id), Number(l.qty)]),
    openItems: open.map((a) => String(a.item_id)),
  };
}

/** Deterministic barrier: wait until some backend is queued on an ungranted lock. */
async function waitForLockWaiter(observer: postgres.Sql, deadlineMs = 15_000) {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    const [r] = await observer`select count(*)::int as n from pg_locks where not granted`;
    if (Number(r!.n) > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('no backend ever waited on the correction locks');
}

const untouched = (w: World) => ({
  status: 'accepted',
  productId: w.PB,
  completedLogs: 0,
  entries: [],
  ledger: [],
  openItems: [w.B],
});

describe('booking completion freshness against PostgreSQL', () => {
  it('old dialog after a service correction: 409 completion_stale, no status, log, draft, release or ledger', async () => {
    const w = await world();
    const shown = await preview(w); // dialog opened on A
    await correctToB(w); // correction commits A → B
    for (const route of [scheduling, pos] as Route[]) {
      const res = await route.POST(
        event(w, 'POST', {
          completionRevision: shown?.completionRevision,
          lines: linesFrom(shown, w.A),
        }),
      );
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe('completion_stale');
    }
    // A stale deliberate "nothing used" must not release the new reservation either.
    const empty = await scheduling.POST(
      event(w, 'POST', { completionRevision: shown?.completionRevision, lines: [] }),
    );
    expect(empty.status).toBe(409);
    expect(await facts(w)).toEqual(untouched(w));
  });

  it('bare status PATCH behind a correction that adds stock refuses: consumption_confirmation_required, nothing issued', async () => {
    const w = await world({ plain: true }); // nothing to confirm when the PATCH is sent
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const correctionHoldsLocks = new Promise<void>((r) => (locked = r));
    const correction = correctToB(w, hold, locked);
    await correctionHoldsLocks;
    const patched = bookingRoute.PATCH(event(w, 'PATCH', { status: 'completed' }));
    const observer = child.connect();
    clients.push(observer);
    await waitForLockWaiter(observer);
    release();
    await correction; // the service is now B, with an open B reservation nobody confirmed
    const res = await patched;
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      'consumption_confirmation_required',
    );
    expect(await facts(w)).toEqual(untouched(w));
  });

  it('in-flight old POST waiting behind the correction locks refuses after they commit', async () => {
    const w = await world();
    const shown = await preview(w);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const correctionHoldsLocks = new Promise<void>((r) => (locked = r));
    const correction = correctToB(w, hold, locked);
    await correctionHoldsLocks;
    const posted = scheduling.POST(
      event(w, 'POST', {
        completionRevision: shown?.completionRevision,
        lines: linesFrom(shown, w.A),
      }),
    );
    const observer = child.connect();
    clients.push(observer);
    await waitForLockWaiter(observer); // the old POST is genuinely queued, not finished
    release();
    await correction;
    const res = await posted;
    expect(res.status).toBe(409);
    expect(await facts(w)).toEqual(untouched(w));
  });

  it('legacy request without a revision refuses, including lines null and []', async () => {
    const w = await world();
    for (const body of [{}, { lines: null }, { lines: [] }, { lines: [{ itemId: w.A, qty: 1 }] }]) {
      const res = await scheduling.POST(event(w, 'POST', body));
      expect(res.status).toBe(409);
    }
    const f = await facts(w);
    expect(f).toEqual({ ...untouched(w), productId: w.PA, openItems: [w.A] });
  });

  it('fresh preview then confirm: one status log, one posted issue of the corrected item', async () => {
    const w = await world();
    await correctToB(w);
    const fresh = await preview(w, pos as Route);
    expect(fresh?.productId).toBe(w.PB);
    expect(fresh?.accruals.map((a) => a.itemId)).toEqual([w.B]);
    const res = await scheduling.POST(
      event(w, 'POST', {
        completionRevision: fresh?.completionRevision,
        lines: linesFrom(fresh, w.B),
      }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { stockWarning: unknown }).stockWarning).toBeNull();
    expect(await facts(w)).toEqual({
      status: 'completed',
      productId: w.PB,
      completedLogs: 1,
      entries: ['submitted'],
      ledger: [[w.B, -1]],
      openItems: [],
    });
    // A late identical request is a stale refusal with zero writes.
    const late = await scheduling.POST(
      event(w, 'POST', {
        completionRevision: fresh?.completionRevision,
        lines: linesFrom(fresh, w.B),
      }),
    );
    expect(late.status).toBe(409);
    expect((await facts(w)).completedLogs).toBe(1);
  });

  it('concurrent identical confirms: exactly one completes, the other refuses', async () => {
    const w = await world();
    const p = await preview(w);
    const body = { completionRevision: p?.completionRevision, lines: linesFrom(p, w.A) };
    const second = ctxFor(w.org, w.boss); // an independent backend
    const results = await Promise.all([
      scheduling.POST(event(w, 'POST', body)),
      scheduling.POST(event(w, 'POST', body, second)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const f = await facts(w);
    expect(f.completedLogs).toBe(1);
    expect(f.entries).toEqual(['submitted']);
    expect(f.ledger).toEqual([[w.A, -1]]);
  });

  it('a draft from before partial deduction stays a draft, and a fresh preview posts it in full', async () => {
    const w = await world();
    await owner`update public.sched_bookings set status = 'completed' where id = ${w.booking}`;
    await createEntry(
      w.ctx,
      {
        type: 'issue',
        lines: [{ itemId: w.A, qty: 8, fromWarehouseId: w.wh }], // only 5 in stock
        metadata: { source: 'booking', sourceId: w.booking },
      },
      actor(w.boss),
    );
    const retry = async () => {
      const p = await preview(w);
      const res = await scheduling.POST(
        event(w, 'POST', { completionRevision: p?.completionRevision }),
      );
      return ((await res.json()) as { stockWarning: Record<string, unknown> | null }).stockWarning;
    };
    expect(await retry()).toMatchObject({
      code: 'negative_stock',
      draft: true,
      items: [{ needed: 8, left: 5, deducted: 0, missing: 8 }],
    });
    expect(await facts(w)).toMatchObject({ entries: ['draft'], ledger: [], openItems: [w.A] });
    expect(await flag(w)).toBeNull();
    await receive(w, w.A, 10);
    expect(await retry()).toBeNull();
    expect(await facts(w)).toMatchObject({ entries: ['submitted'], ledger: [[w.A, -8]] });
    expect(await binQty(w)).toBe(7);
  });

  it('an unexpected SQL failure rolls back status, log and draft together', async () => {
    const w = await world();
    const p = await preview(w);
    await owner.unsafe(`create or replace function public.cmp_injected_failure() returns trigger
      language plpgsql as $$ begin raise exception 'injected failure'; end $$`);
    await owner.unsafe(`create trigger cmp_injected_failure before insert on public.stk_entries
      for each row when (new.org_id = '${w.org}') execute function public.cmp_injected_failure()`);
    try {
      await expect(
        scheduling.POST(
          event(w, 'POST', { completionRevision: p?.completionRevision, lines: linesFrom(p, w.A) }),
        ),
      ).rejects.toThrow();
    } finally {
      await owner.unsafe('drop trigger cmp_injected_failure on public.stk_entries');
    }
    expect(await facts(w)).toEqual({ ...untouched(w), productId: w.PA, openItems: [w.A] });
  });
});

const flag = async (w: World) =>
  (
    await owner`select metadata->'stockShortage' as f from public.sched_bookings where id = ${w.booking}`
  )[0]!.f as { items: Record<string, unknown>[]; closedAt?: string; closedBy?: string } | null;

async function receive(w: World, itemId: string, qty: number) {
  const e = await createEntry(
    w.ctx,
    { type: 'receipt', lines: [{ itemId, qty, rate: 10, toWarehouseId: w.wh }] },
    actor(w.boss),
  );
  await submitEntry(w.ctx, e.id, actor(w.boss));
}

/** Confirm these quantities (by item) on a fresh preview; returns the response body. */
async function use(w: World, qtys: Record<string, number>) {
  const p = await preview(w);
  const res = await scheduling.POST(
    event(w, 'POST', {
      completionRevision: p?.completionRevision,
      lines: Object.entries(qtys).map(([itemId, qty]) => ({ itemId, qty, qtyConsumption: qty })),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { stockWarning: Record<string, unknown> | null };
}
const close = async (w: World, bookingId = w.booking) =>
  shortages.POST({
    locals: { user: { id: 'u1', displayName: 'Staff' }, ctx: w.ctx },
    params: { bookingId },
  } as never);

/** Confirm the preview as shown: the same body the dialog posts. */
async function complete(w: World) {
  const p = await preview(w);
  const res = await scheduling.POST(
    event(w, 'POST', { completionRevision: p?.completionRevision, lines: linesFrom(p, w.A) }),
  );
  expect(res.status).toBe(200);
}

const binQty = async (w: World) =>
  Number(
    (
      await owner`select qty::float8 as q from public.stk_bins where org_id = ${w.org} and item_id = ${w.A}`
    )[0]!.q,
  );

/** A submitted sale whose service line charges the booking (`linked` false: a bundle line). */
async function chargeOnSale(w: World, linked = true, qty = 1) {
  const [shift] =
    await owner`insert into public.pos_shifts(org_id,status,opened_by) values (${w.org},'open',${w.boss}) returning id`;
  const [ticket] =
    await owner`insert into public.pos_tickets(org_id,human_id,shift_id,subtotal,total,created_by)
      values (${w.org}, 'POS-U-1', ${shift!.id}, 1150, 1150, ${w.boss}) returning id, human_id`;
  const [line] =
    await owner`insert into public.pos_ticket_lines(org_id,ticket_id,kind,fin_product_id,booking_id,description,qty,unit_price,total)
      values (${w.org}, ${ticket!.id}, 'service', ${w.PA}, ${linked ? w.booking : null}, 'Lips A', ${qty}, 1150, ${1150 * qty}) returning id`;
  return {
    ticketId: String(ticket!.id),
    humanId: String(ticket!.human_id),
    lineId: String(line!.id),
  };
}

describe('undo a completion against PostgreSQL', () => {
  it('the preview names a service with nothing to deduct', async () => {
    expect((await preview(await world({ plain: true })))?.noRecipe).toBe(true);
    expect((await preview(await world()))?.noRecipe).toBe(false);
  });

  it('unpaid: the issue is reversed and audited, the reservation reopens, the confirmed status returns, and it completes again', async () => {
    const w = await world(); // an accepted (confirmed) appointment
    await complete(w);
    expect(await binQty(w)).toBe(4);
    const res = await scheduling.DELETE(event(w, 'DELETE'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; status: string; stock: string };
    expect(body).toMatchObject({ outcome: 'slot', status: 'accepted', stock: 'returned' });
    const f = await facts(w);
    expect(f).toMatchObject({ status: 'accepted', entries: ['cancelled'], openItems: [w.A] });
    const audit = await owner`select a.op, a.actor_id from public.doc_audit_log a
      join public.stk_entries e on e.id = a.ref_id
      where a.org_id = ${w.org} and a.ref_type = 'stk_entry' and e.status = 'cancelled'`;
    expect(audit.map((r) => [r.op, r.actor_id])).toEqual([['workflow', w.boss]]);
    expect(f.ledger.map(([, q]) => q).sort()).toEqual([-1, 1]);
    expect(await binQty(w)).toBe(5);
    const log =
      await owner`select from_status, to_status, reason from public.sched_booking_status_log
      where booking_id = ${w.booking} and reason = 'completion_undone'`;
    expect(log.map((r) => [r.from_status, r.to_status])).toEqual([['completed', 'accepted']]);
    await complete(w); // the reopened reservation is asked for again
    expect(await binQty(w)).toBe(4);
    expect((await facts(w)).entries.sort()).toEqual(['cancelled', 'submitted']);
  });

  it('charged on a sale: the issue is reversed and the paid service returns to the tray', async () => {
    const w = await world();
    await complete(w);
    const sale = await chargeOnSale(w);
    const res = await pos.DELETE!(event(w, 'DELETE'));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { outcome: string }).outcome).toBe('tray');
    const f = await facts(w);
    expect(f).toMatchObject({ status: 'cancelled', entries: ['cancelled'], openItems: [] });
    expect(await binQty(w)).toBe(5);
    const [line] =
      await owner`select booking_id from public.pos_ticket_lines where id = ${sale.lineId}`;
    expect(line!.booking_id).toBeNull();
  });

  it('drawn from a package: the issue is reversed and the session goes back to the client', async () => {
    const w = await world();
    await complete(w);
    const sale = await chargeOnSale(w, false);
    const [grant] =
      await owner`insert into public.pos_package_grants(org_id,party_id,source_ticket_id,source_line_id,package_product_id,service_product_id,sessions_total)
        values (${w.org}, ${randomUUID()}, ${sale.ticketId}, ${sale.lineId}, ${w.PB}, ${w.PA}, 3) returning id`;
    const [session] =
      await owner`insert into public.pos_package_redemptions(org_id,grant_id,booking_id,redeemed_by)
        values (${w.org}, ${grant!.id}, ${w.booking}, ${w.boss}) returning id`;
    const res = await scheduling.DELETE(event(w, 'DELETE'));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { outcome: string }).outcome).toBe('package');
    expect(await facts(w)).toMatchObject({ status: 'cancelled', entries: ['cancelled'] });
    expect(await binQty(w)).toBe(5);
    const [r] =
      await owner`select reversed_at from public.pos_package_redemptions where id = ${session!.id}`;
    expect(r!.reversed_at).not.toBeNull();
  });

  it('charged after a short completion: what left returns and the flag is cleared', async () => {
    const w = await world();
    await use(w, { [w.A]: 8 });
    expect(await facts(w)).toMatchObject({ entries: ['submitted'], openItems: [] });
    expect(await binQty(w)).toBe(0);
    await chargeOnSale(w);
    const res = await scheduling.DELETE(event(w, 'DELETE'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: 'tray', stock: 'returned' });
    expect(await facts(w)).toMatchObject({
      status: 'cancelled',
      entries: ['cancelled'],
      openItems: [],
    });
    expect(await binQty(w)).toBe(5);
    expect(await flag(w)).toBeNull();
  });

  it('no status history and nothing issued: back to pending, and no stock is claimed back', async () => {
    const w = await world({ plain: true });
    await owner`update public.sched_bookings set status = 'completed' where id = ${w.booking}`;
    const res = await scheduling.DELETE(event(w, 'DELETE'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      outcome: 'slot',
      status: 'pending',
      stock: 'none',
      reversedEntryId: null,
    });
    expect((await facts(w)).status).toBe('pending');
  });

  it('a visit closed by the clock gets to_close back only while its day has passed', async () => {
    const closed = async (w: World) => {
      await owner`update public.sched_bookings
        set start_time = now() - interval '2 days', end_time = now() - interval '2 days' + interval '15 minutes', status = 'to_close'
        where id = ${w.booking}`;
      await owner`insert into public.sched_booking_status_log(org_id,booking_id,from_status,to_status,reason)
        values (${w.org}, ${w.booking}, 'accepted', 'to_close', 'clock_local_midnight')`;
      await complete(w);
    };
    const past = await world();
    await closed(past);
    const stays = await scheduling.DELETE(event(past, 'DELETE'));
    expect(await stays.json()).toMatchObject({ outcome: 'slot', status: 'to_close' });
    const moved = await world();
    await closed(moved);
    // Rebooked after the completion: dragged to next week before the undo.
    await owner`update public.sched_bookings
      set start_time = now() + interval '7 days', end_time = now() + interval '7 days' + interval '15 minutes'
      where id = ${moved.booking}`;
    const res = await scheduling.DELETE(event(moved, 'DELETE'));
    expect(await res.json()).toMatchObject({ outcome: 'slot', status: 'accepted' });
    expect((await facts(moved)).status).toBe('accepted');
  });

  it('refuses without writing: not completed, or the supplies left with the sale', async () => {
    const w = await world();
    const early = await scheduling.DELETE(event(w, 'DELETE'));
    expect(early.status).toBe(409);
    expect(((await early.json()) as { error: string }).error).toBe('not_completed');
    await complete(w);
    const sale = await chargeOnSale(w);
    const mark = { ...sale, at: new Date().toISOString() };
    await owner`update public.sched_bookings
      set metadata = coalesce(metadata, '{}'::jsonb) || ${owner.json({ issuedAtSale: mark })}
      where id = ${w.booking}`;
    const before = await facts(w);
    const res = await scheduling.DELETE(event(w, 'DELETE'));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('issued_at_sale');
    expect(await facts(w)).toEqual(before);
    expect(await binQty(w)).toBe(4);
  });
});

describe('a service short of a supply against PostgreSQL', () => {
  const accruals = async (w: World) =>
    (
      await owner`select status, realized_qty::float8 as used from public.stk_accruals
        where source_id = ${w.booking} order by item_id = ${w.B}`
    ).map((r) => [r.status, r.used]);
  /** 2 of A on the shelf (5 received, 3 taken out). */
  async function twoLeft(opts: { both?: boolean } = {}) {
    const w = await world();
    for (const item of opts.both ? [w.A, w.B] : [w.A]) {
      const e = await createEntry(
        w.ctx,
        { type: 'issue', lines: [{ itemId: item, qty: 3, fromWarehouseId: w.wh }] },
        actor(w.boss),
      );
      await submitEntry(w.ctx, e.id, actor(w.boss));
    }
    if (opts.both) {
      await owner`insert into public.stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${w.org},${w.PA},${w.B},1)`;
      await accrueConsumption(w.ctx, {
        source: 'booking',
        sourceId: w.booking,
        finProductId: w.PA,
      });
    }
    return w;
  }

  it('3 needed, 2 left: 2 leave, 1 is flagged, nothing stays reserved, and no repeat deducts again', async () => {
    const w = await twoLeft();
    await owner`insert into public.stock_work_intents(org_id,source,source_id,revision,job_id,payload,state)
      values (${w.org},'booking',${w.booking},${randomUUID()},'fixture',${owner.json({ kind: 'booking_accrue' })},'pending')`;
    const short = {
      code: 'negative_stock',
      items: [{ itemName: 'A', needed: 3, left: 2, deducted: 2, missing: 1 }],
    };
    expect((await use(w, { [w.A]: 3 })).stockWarning).toMatchObject(short);
    const after = await facts(w);
    expect(after).toMatchObject({
      status: 'completed',
      completedLogs: 1,
      entries: ['submitted'],
      ledger: [[w.A, -2]],
      openItems: [],
    });
    expect(await binQty(w)).toBe(0);
    expect(await accruals(w)).toEqual([['realized', 2]]);
    // No stock work is left behind, so nothing (a cost correction, a job) waits for this visit.
    expect(
      await owner`select state, error from public.stock_work_intents where source_id = ${w.booking}`,
    ).toEqual([{ state: 'settled', error: null }]);
    // New stock does not leave late: a repeat keeps the flag and moves nothing.
    await receive(w, w.A, 10);
    expect((await use(w, { [w.A]: 3 })).stockWarning).toMatchObject(short);
    expect(await facts(w)).toEqual(after);
    expect(await binQty(w)).toBe(10);
    // The flag holds quantities only, because every reader of the appointment sees it.
    expect(Object.keys((await flag(w))!.items[0]!).sort()).toEqual(
      ['deducted', 'itemId', 'itemName', 'left', 'missing', 'needed', 'unit'].sort(),
    );
  });

  it('undo returns the 2 that left, not 3, clears the flag and reserves again', async () => {
    const w = await twoLeft();
    await use(w, { [w.A]: 3 });
    const res = await scheduling.DELETE(event(w, 'DELETE'));
    expect(await res.json()).toMatchObject({ outcome: 'slot', stock: 'returned' });
    expect(await binQty(w)).toBe(2);
    expect(await flag(w)).toBeNull();
    expect((await facts(w)).openItems).toEqual([w.A]);
    expect((await use(w, { [w.A]: 1 })).stockWarning).toBeNull();
    expect(await binQty(w)).toBe(1);
  });

  it('nothing left: no entry, all of it flagged, no late deduction, and undo reserves again', async () => {
    const w = await twoLeft();
    await owner`update public.stk_bins set qty = 0 where org_id = ${w.org} and item_id = ${w.A}`;
    expect((await use(w, { [w.A]: 3 })).stockWarning).toMatchObject({
      items: [{ needed: 3, left: 0, deducted: 0, missing: 3 }],
    });
    expect(await facts(w)).toMatchObject({ status: 'completed', entries: [], openItems: [] });
    await receive(w, w.A, 10);
    expect((await use(w, { [w.A]: 3 })).stockWarning).toMatchObject({ code: 'negative_stock' });
    expect(await facts(w)).toMatchObject({ entries: [], ledger: [] });
    const undone = await scheduling.DELETE(event(w, 'DELETE'));
    expect(await undone.json()).toMatchObject({ outcome: 'slot', stock: 'none' });
    expect(await flag(w)).toBeNull();
    expect((await facts(w)).openItems).toEqual([w.A]);
    expect(await binQty(w)).toBe(10);
  });

  it('short of two supplies: both are named, each with what was left', async () => {
    const w = await twoLeft({ both: true });
    await owner`update public.stk_bins set qty = 0 where org_id = ${w.org} and item_id = ${w.B}`;
    const { stockWarning } = await use(w, { [w.A]: 3, [w.B]: 1 });
    const items = stockWarning!.items as { itemName: string }[];
    expect(items.toSorted((a, b) => a.itemName.localeCompare(b.itemName))).toMatchObject([
      { itemName: 'A', needed: 3, left: 2, deducted: 2 },
      { itemName: 'B', needed: 1, left: 0, deducted: 0 },
    ]);
    expect((await facts(w)).ledger).toEqual([[w.A, -2]]);
    // A left in part, B not at all: neither holds a reservation.
    expect(await accruals(w)).toEqual([
      ['realized', 2],
      ['released', null],
    ]);
    await scheduling.DELETE(event(w, 'DELETE'));
    expect((await facts(w)).openItems.sort()).toEqual([w.A, w.B].sort());
  });

  it('a person closes the flag: stock does not move, twice is once, and a repeat stays quiet', async () => {
    const w = await twoLeft();
    expect(await close(w).catch((e: { status: number }) => e.status)).toBe(404);
    await use(w, { [w.A]: 3 });
    // A count already found the shelf empty; then new stock arrives.
    await receive(w, w.A, 4);
    expect((await close(w)).status).toBe(200);
    const closed = await flag(w);
    expect(closed).toMatchObject({ closedBy: w.boss, items: [{ needed: 3, deducted: 2 }] });
    expect((await close(w)).status).toBe(200);
    expect(await flag(w)).toEqual(closed);
    expect(await binQty(w)).toBe(4);
    const audits =
      await owner`select changes from public.doc_audit_log where ref_id = ${w.booking} and changes::text like '%stockShortage%'`;
    expect(audits).toHaveLength(1);
    expect((await use(w, { [w.A]: 3 })).stockWarning).toBeNull();
    expect(await binQty(w)).toBe(4);
    // Undo still returns exactly what left.
    await scheduling.DELETE(event(w, 'DELETE'));
    expect(await binQty(w)).toBe(6);
    expect(await flag(w)).toBeNull();
    // Another organization cannot close it.
    const other = await world();
    expect(await close(other, w.booking).catch((e: { status: number }) => e.status)).toBe(404);
  });

  it('cancelling the stock entry itself also returns 2 and clears the flag; an editor cannot set it', async () => {
    const w = await twoLeft();
    await use(w, { [w.A]: 3 });
    await bookingRoute.PATCH(event(w, 'PATCH', { metadata: { stockShortage: null, note: 'x' } }));
    expect(await flag(w)).not.toBeNull();
    const [entry] =
      await owner`select id from public.stk_entries where metadata->>'sourceId' = ${w.booking}`;
    await cancelEntry(w.ctx, String(entry!.id), actor(w.boss));
    expect(await binQty(w)).toBe(2);
    expect(await flag(w)).toBeNull();
  });

  const take = async (w: World, itemId: string, qty: number) => {
    const e = await createEntry(
      w.ctx,
      { type: 'issue', lines: [{ itemId, qty, fromWarehouseId: w.wh }] },
      actor(w.boss),
    );
    await submitEntry(w.ctx, e.id, actor(w.boss));
  };
  const confirmWith = async (w: World, lines: unknown[], ctx?: CoreCtx) => {
    const p = await preview(w);
    return scheduling.POST(
      event(w, 'POST', { completionRevision: p?.completionRevision, lines }, ctx),
    );
  };

  it('a crumb below 2 is rounded down: the flag says what moved, and stock never goes below zero', async () => {
    const w = await world();
    await take(w, w.A, 3.00000000005); // 1.99999999995 left
    await use(w, { [w.A]: 3 });
    expect((await facts(w)).ledger).toEqual([[w.A, -1.9999]]);
    expect(await flag(w)).toMatchObject({ items: [{ deducted: 1.9999, missing: 1.0001 }] });
    expect(await binQty(w)).toBeGreaterThanOrEqual(0);
  });

  it('a quantity in stock units is compared as it posts, not rounded first', async () => {
    const w = await world();
    await take(w, w.A, 4.75); // 0.25 left
    const res = await confirmWith(w, [{ itemId: w.A, qty: 0.25004 }]);
    expect(res.status).toBe(200);
    expect(await facts(w)).toMatchObject({ entries: ['submitted'], ledger: [[w.A, -0.25]] });
    expect(await flag(w)).toMatchObject({ items: [{ deducted: 0.25, missing: 0.00004 }] });
  });

  it('after the stock entry is cancelled by hand, confirming again deducts nothing; undo and complete does', async () => {
    const w = await twoLeft({ both: true });
    await owner`update public.stk_bins set qty = 0 where org_id = ${w.org} and item_id = ${w.B}`;
    await use(w, { [w.A]: 3, [w.B]: 1 });
    const [entry] =
      await owner`select id from public.stk_entries where metadata->>'sourceId' = ${w.booking}`;
    await cancelEntry(w.ctx, String(entry!.id), actor(w.boss));
    expect(await binQty(w)).toBe(2);
    for (const qty of [3, 1]) expect((await use(w, { [w.A]: qty })).stockWarning).toBeNull();
    expect(await binQty(w)).toBe(2);
    expect(await facts(w)).toMatchObject({ entries: ['cancelled'], openItems: [] });
    // The undo has no stock left to return, and reserves both supplies again.
    const undone = await scheduling.DELETE(event(w, 'DELETE'));
    expect(await undone.json()).toMatchObject({ outcome: 'slot', stock: 'none' });
    expect(await binQty(w)).toBe(2);
    expect((await facts(w)).openItems.sort()).toEqual([w.A, w.B].sort());
    await use(w, { [w.A]: 1 });
    expect(await binQty(w)).toBe(1);
  });

  it('a quantity that rounds to zero refuses one service: nothing is saved', async () => {
    const w = await world();
    const before = await facts(w);
    const res = await confirmWith(w, [{ itemId: w.A, qty: 0.00001, qtyConsumption: 0.00001 }]);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'completion_blocked', bookingId: w.booking });
    expect(await facts(w)).toEqual(before);
  });

  it('two people complete a short treatment at the same time: one does, and 2 leave once', async () => {
    const w = await twoLeft();
    const p = await preview(w);
    const body = {
      completionRevision: p?.completionRevision,
      lines: [{ itemId: w.A, qty: 3, qtyConsumption: 3 }],
    };
    const results = await Promise.all([
      scheduling.POST(event(w, 'POST', body)),
      scheduling.POST(event(w, 'POST', body, ctxFor(w.org, w.boss))),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await facts(w)).toMatchObject({
      completedLogs: 1,
      entries: ['submitted'],
      ledger: [[w.A, -2]],
    });
    expect(await binQty(w)).toBe(0);
    expect((await flag(w))!.items).toHaveLength(1);
  });

  it('another organization cannot close a flag that is still set', async () => {
    const w = await twoLeft();
    await use(w, { [w.A]: 3 });
    const set = await flag(w);
    const other = await world();
    expect(await close(other, w.booking).catch((e: { status: number }) => e.status)).toBe(404);
    expect(await flag(w)).toEqual(set);
  });

  it('without stock access the answers and the appointment carry quantities and the name only', async () => {
    const w = await twoLeft();
    await owner`update public.stk_items set name = 'Vial', uom = 'bottle', consumption_uom = 'mL', units_per_stock_uom = 500 where id = ${w.A}`;
    await owner`update public.stk_bins set qty = 0.004 where org_id = ${w.org} and item_id = ${w.A}`;
    access.stock = false;
    const done = (await use(w, { [w.A]: 3 })) as Record<string, unknown>;
    const items = [{ itemName: 'Vial', unit: 'mL', needed: 3, left: 2, deducted: 2, missing: 1 }];
    const warning = {
      bookingId: w.booking,
      message: 'Vial: needs 3 mL, 2 mL left. 2 mL deducted, 1 mL missing.',
      items,
    };
    expect(done).toEqual({ ok: true, stockWarning: warning, stockWarnings: [warning] });
    const detail = await (await bookingRoute.GET(event(w, 'GET'))).json();
    expect(detail.stockShortages).toEqual([{ bookingId: w.booking, items }]);
    expect(detail.accrual).toBeNull();
    expect(JSON.stringify(detail.booking)).not.toContain('stockShortage');
    const undone = await (await scheduling.DELETE(event(w, 'DELETE'))).json();
    expect(undone).toEqual({ ok: true, outcome: 'slot', status: 'accepted', stock: 'returned' });
  });

  it('no list, edit or sale answer carries the stock marks of an appointment; its visit keys stay', async () => {
    const w = await twoLeft();
    const groupId = randomUUID();
    await owner`update public.sched_bookings set metadata = ${owner.json({ groupId, groupSeq: 0 })} where id = ${w.booking}`;
    const put = async (body: unknown) =>
      (await notesRoute.PUT(event(w, 'PATCH', body))).json() as Promise<Record<string, unknown>>;
    const answers = async () => {
      const list = await listRoute.GET({
        locals: { ctx: w.ctx },
        url: new URL('http://hub.test/api/scheduling/bookings'),
      } as never);
      return {
        list: ((await list.json()) as { bookings: unknown[] }).bookings[0],
        assistant: (await queryAssistantBookings(w.ctx)).bookings[0],
        notes: (await put({ notes: 'x' })).booking,
        stale: (await put({ notes: 'y', expectedUpdatedAt: '2020-01-01T00:00:00Z' })).current,
      };
    };
    const clean = (seen: Record<string, unknown>) => {
      for (const [where, booking] of Object.entries(seen))
        expect({ where, metadata: (booking as { metadata: unknown }).metadata }).toEqual({
          where,
          metadata: { groupId, groupSeq: 0 },
        });
    };
    await use(w, { [w.A]: 3 });
    clean(await answers());
    // The same mark on an appointment a sale line is linked to, now and on a repeat.
    const sale = await chargeOnSale(w, false);
    const line = { ticketId: sale.ticketId, lineId: sale.lineId };
    const linked = await linkTicketLineToBooking(w.ctx, { ...line, bookingId: w.booking });
    const again = await bookAndLinkTicketLine(w.ctx, {
      ...line,
      eventTypeId: w.TB,
      start: new Date(),
    });
    expect(again.created).toBe(false);
    clean({ linked: linked.booking, again: again.booking });

    const [entry] =
      await owner`select id from public.stk_entries where metadata->>'sourceId' = ${w.booking}`;
    await cancelEntry(w.ctx, String(entry!.id), actor(w.boss));
    clean(await answers());
  });

  it('an older draft from two warehouses names what one of them lacks, without saying which', async () => {
    const w = await world();
    const [empty] =
      await owner`insert into public.stk_warehouses(org_id,name) values (${w.org},'Annex') returning id`;
    await owner`update public.sched_bookings set status = 'completed' where id = ${w.booking}`;
    await createEntry(
      w.ctx,
      {
        type: 'issue',
        lines: [
          { itemId: w.A, qty: 2, fromWarehouseId: w.wh }, // 5 in stock
          { itemId: w.A, qty: 2, fromWarehouseId: String(empty!.id) },
        ],
        metadata: { source: 'booking', sourceId: w.booking },
      },
      actor(w.boss),
    );
    access.stock = false;
    const { stockWarning } = await use(w, {});
    expect(stockWarning).toMatchObject({
      draft: true,
      items: [{ itemName: 'A', needed: 2, left: 0, deducted: 0, missing: 2 }],
    });
    for (const id of [w.wh, String(empty!.id)])
      expect(JSON.stringify(stockWarning)).not.toContain(id);
  });

  it('a very small amount that is missing is not flagged as 0', async () => {
    const w = await twoLeft({ both: true });
    await owner`update public.stk_bins set qty = 0 where org_id = ${w.org} and item_id = ${w.B}`;
    const res = await confirmWith(w, [
      { itemId: w.A, qty: 3 },
      { itemId: w.B, qty: 0.000000002 },
    ]);
    expect(res.status).toBe(200);
    expect((await flag(w))!.items.find((i) => i.itemId === w.B)).toMatchObject({
      needed: 0.000000002,
      missing: 0.000000002,
    });
    // Smaller still, as an exact balance can be short.
    expect(plainQty(4e-11)).toBe(4e-11);
  });

  it('a supply that posts in full by itself also leaves in full beside one that is out', async () => {
    const w = await twoLeft({ both: true });
    await take(w, w.A, 2);
    await owner`update public.stk_items set units_per_stock_uom = 100 where id = ${w.A}`;
    await receive(w, w.A, 0.3); // 30 mL of a 100 mL bottle
    await take(w, w.A, 0.1);
    await owner`update public.stk_bins set qty = 0 where org_id = ${w.org} and item_id = ${w.B}`;
    await use(w, { [w.A]: 20, [w.B]: 1 });
    expect((await facts(w)).ledger).toEqual([[w.A, -0.2]]);
    expect((await flag(w))!.items).toMatchObject([{ itemId: w.B, needed: 1, missing: 1 }]);
    expect(await binQty(w)).toBeCloseTo(0, 9);
  });

  it('two lines of one supply at the tolerance: posting refuses them, so the check calls it short', async () => {
    const w = await twoLeft();
    await owner`update public.stk_bins set qty = 1.199999999 where org_id = ${w.org} and item_id = ${w.A}`;
    const res = await confirmWith(w, [
      { itemId: w.A, qty: 0.1 },
      { itemId: w.A, qty: 1.1 },
    ]);
    expect(res.status).toBe(200);
    expect((await facts(w)).ledger).toEqual([[w.A, -1.1999]]);
    expect((await flag(w))!.items).toMatchObject([
      { itemId: w.A, needed: 1.2, left: 1.1999, deducted: 1.1999, missing: 0.0001 },
    ]);
  });

  it('an older draft with two such lines names the supply to someone without stock access', async () => {
    const w = await twoLeft();
    await owner`update public.sched_bookings set status = 'completed' where id = ${w.booking}`;
    await owner`update public.stk_bins set qty = 1.199999999 where org_id = ${w.org} and item_id = ${w.A}`;
    await createEntry(
      w.ctx,
      {
        type: 'issue',
        lines: [0.1, 1.1].map((qty) => ({ itemId: w.A, qty, fromWarehouseId: w.wh })),
        metadata: { source: 'booking', sourceId: w.booking },
      },
      actor(w.boss),
    );
    access.stock = false;
    expect((await use(w, {})).stockWarning).toMatchObject({
      draft: true,
      items: [{ itemName: 'A', needed: 1.2, deducted: 0 }],
    });
  });

  it('asking for completed again refuses on an older draft that cannot post; another edit saves', async () => {
    const w = await world();
    await owner`update public.sched_bookings set status = 'completed' where id = ${w.booking}`;
    const [old] =
      await owner`insert into public.stk_warehouses(org_id,name) values (${w.org},'Old') returning id`;
    await createEntry(
      w.ctx,
      {
        type: 'issue',
        lines: [{ itemId: w.A, qty: 1, fromWarehouseId: String(old!.id) }],
        metadata: { source: 'booking', sourceId: w.booking },
      },
      actor(w.boss),
    );
    await owner`update public.stk_warehouses set archived_at = now() where id = ${old!.id}`;
    const row = async () =>
      (
        await owner`select to_jsonb(b) as row from public.sched_bookings b where id = ${w.booking}`
      )[0]!.row as Record<string, unknown>;
    const before = await row();
    const status = { status: 'completed' };
    for (const res of [
      await groupRoute.POST(event(w, 'POST', status)),
      await bookingRoute.PATCH(event(w, 'PATCH', { ...status, title: 'New title' })),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'completion_blocked' });
    }
    expect(await row()).toEqual(before);
    expect((await facts(w)).entries).toEqual(['draft']);
    const edit = await bookingRoute.PATCH(event(w, 'PATCH', { title: 'New title' }));
    expect(edit.status).toBe(200);
    expect(await row()).toMatchObject({ status: 'completed', title: 'New title' });
  });
});

describe('a completion proposes the quantity sold against PostgreSQL', () => {
  /** Another appointment of the same client for the same service, optionally tied to a sale line. */
  async function sibling(w: World, lineId: string | null): Promise<World> {
    const [b] =
      await owner`insert into public.sched_bookings(org_id,uid,event_type_id,resource_id,start_time,end_time,status,title,product_id,metadata)
        select org_id, ${randomUUID()}, event_type_id, resource_id, now() + interval '1 day', now() + interval '25 hours', 'accepted', 'Lips A again', product_id,
          ${owner.json(lineId ? { followUpOf: { lineId } } : {})}
        from public.sched_bookings where id = ${w.booking} returning id`;
    const booking = String(b!.id);
    await accrueConsumption(w.ctx, { source: 'booking', sourceId: booking, finProductId: w.PA });
    return { ...w, booking };
  }
  const proposed = async (w: World, route?: Route) => {
    const p = await preview(w, route);
    return { n: p?.accruals.map((a) => a.qtyConsumption), sold: p?.sold };
  };
  const confirmAs = async (w: World, qty: number) => {
    const p = await preview(w);
    const lines = qty > 0 ? [{ itemId: w.A, qty, qtyConsumption: qty }] : [];
    const res = await scheduling.POST(
      event(w, 'POST', { completionRevision: p?.completionRevision, lines }),
    );
    expect(res.status).toBe(200);
  };
  const askGateway = (w: World, body: object) =>
    gateway.POST({
      ...(event(w, 'POST', { bookingId: w.booking, ...body }) as object),
      url: new URL('http://hub.test/api/gateway/actions/booking-complete'),
    } as never);

  it('created, charged with quantity 2, completed: every entry point proposes 2 and issues 2 once', async () => {
    const w = await world();
    expect(await proposed(w)).toEqual({ n: [1], sold: null }); // never charged: as before
    const before = await preview(w);
    await chargeOnSale(w, true, 2);
    const want = { n: [2], sold: { units: 2, usedElsewhere: {} } };
    expect(await proposed(w)).toEqual(want);
    expect(await proposed(w, pos as Route)).toEqual(want);
    // The window opened before the charge showed 1: it cannot complete on that.
    const old = await scheduling.POST(
      event(w, 'POST', { completionRevision: before?.completionRevision, lines: null }),
    );
    expect(old.status).toBe(409);
    // The agent confirms without lines: "as proposed".
    const asked = (await (await askGateway(w, { confirm: false })).json()) as {
      preview: { completionRevision: string; accruals: { qtyConsumption: number }[] };
    };
    expect(asked.preview.accruals.map((a) => a.qtyConsumption)).toEqual([2]);
    const done = await askGateway(w, {
      confirm: true,
      completionRevision: asked.preview.completionRevision,
    });
    expect(done.status).toBe(200);
    expect(await facts(w)).toMatchObject({ entries: ['submitted'], ledger: [[w.A, -2]] });
    expect(await binQty(w)).toBe(3);
  });

  it('two sold, one used per visit: the follow-up of that sale proposes only what is left', async () => {
    const w = await world();
    const sale = await chargeOnSale(w, true, 2);
    const again = await sibling(w, sale.lineId);
    expect((await proposed(again)).n).toEqual([2]); // both still unused
    await confirmAs(w, 1); // staff correct the first visit to the one syringe used
    expect(await proposed(again)).toEqual({
      n: [1],
      sold: { units: 2, usedElsewhere: { [w.A]: 1 } },
    });
    await confirmAs(again, 1);
    expect(await binQty(w)).toBe(3);
    const third = await sibling(w, sale.lineId);
    expect((await proposed(third)).n).toEqual([0]);
    // Confirming "as proposed" issues nothing more.
    const p = await preview(third);
    await scheduling.POST(event(third, 'POST', { completionRevision: p?.completionRevision }));
    expect((await facts(third)).entries).toEqual([]);
    expect(await binQty(w)).toBe(3);
  });

  it('a follow-up of a sale whose supplies left with it proposes nothing more', async () => {
    const w = await world();
    // A bundle charged without an appointment issues at the sale (spec 133).
    await owner`insert into public.fin_product_components(org_id,bundle_product_id,child_product_id,qty)
      values (${w.org}, ${w.PA}, ${w.PB}, 1)`;
    const sale = await chargeOnSale(w, false, 2);
    const e = await createEntry(
      w.ctx,
      { type: 'issue', lines: [{ itemId: w.A, qty: 2, fromWarehouseId: w.wh }] },
      actor(w.boss),
    );
    await submitEntry(w.ctx, e.id, actor(w.boss));
    await owner`update public.pos_tickets set stock_entry_id = ${e.id} where id = ${sale.ticketId}`;
    expect(await proposed(await sibling(w, sale.lineId))).toEqual({
      n: [0],
      sold: { units: 2, usedElsewhere: { [w.A]: 2 } },
    });
  });

  it('undoing the other visit gives its units back to the proposal', async () => {
    const w = await world();
    const sale = await chargeOnSale(w, true, 2);
    const again = await sibling(w, sale.lineId);
    await confirmAs(again, 1);
    expect((await proposed(w)).n).toEqual([1]);
    expect((await scheduling.DELETE(event(again, 'DELETE'))).status).toBe(200);
    expect((await proposed(w)).n).toEqual([2]);
  });

  it('units on a visit whose movement is still a draft count as used, once', async () => {
    const w = await world();
    const sale = await chargeOnSale(w, true, 2);
    const again = await sibling(w, sale.lineId);
    const stock = (qty: number) =>
      owner`update public.stk_bins set qty = ${qty} where org_id = ${w.org} and item_id = ${w.A}`;
    const oneLeft = { n: [1], sold: { units: 2, usedElsewhere: { [w.A]: 1 } } };
    await stock(0);
    await confirmAs(again, 1);
    expect(await proposed(w)).toEqual(oneLeft);
    // Undone, the draft no longer counts.
    expect((await scheduling.DELETE(event(again, 'DELETE'))).status).toBe(200);
    expect((await proposed(w)).n).toEqual([2]);
    // A draft left by an earlier version still waits for stock.
    await owner`update public.sched_bookings set status = 'completed' where id = ${w.booking}`;
    await createEntry(
      w.ctx,
      {
        type: 'issue',
        lines: [{ itemId: w.A, qty: 1, fromWarehouseId: w.wh }],
        metadata: { source: 'booking', sourceId: w.booking },
      },
      actor(w.boss),
    );
    expect(await proposed(again)).toEqual(oneLeft);
    await stock(10);
    await confirmAs(again, 1);
    const p = await preview(w);
    const retry = await scheduling.POST(
      event(w, 'POST', { completionRevision: p?.completionRevision }),
    );
    expect(retry.status).toBe(200);
    expect(await binQty(w)).toBe(8);
    // Posting the draft did not count it a second time.
    expect((await proposed(again)).sold).toEqual(oneLeft.sold);
    expect((await proposed(await sibling(w, sale.lineId))).sold?.usedElsewhere).toEqual({
      [w.A]: 2,
    });
  });

  it.each([
    ['part of it was left', 1, 5],
    ['nothing was left', 1, 0],
    ['nothing was left, 10 per service from a box of 300', 300, 0],
  ])('what a short visit is missing counts as used, once: %s', async (_case, unitsPerBox, left) => {
    const w = await world();
    const perUnit = unitsPerBox === 300 ? 10 : 6;
    await owner`update public.stk_items set units_per_stock_uom = ${unitsPerBox}, consumption_uom = 'u' where id = ${w.A}`;
    await owner`update public.stk_consumption set qty_per_unit = ${perUnit} where org_id = ${w.org} and fin_product_id = ${w.PA}`;
    await owner`update public.stk_bins set qty = ${left} where org_id = ${w.org} and item_id = ${w.A}`;
    await accrueConsumption(w.ctx, { source: 'booking', sourceId: w.booking, finProductId: w.PA });
    const sale = await chargeOnSale(w, true, 2);
    const again = await sibling(w, sale.lineId);
    await confirmAs(w, perUnit);
    expect(await flag(w)).not.toBeNull();
    const oneLeft = { units: 2, usedElsewhere: { [w.A]: perUnit } };
    expect(await proposed(again)).toEqual({ n: [perUnit], sold: oneLeft });
    // Named as an earlier service of the same visit, it still counts once.
    expect((await preview(again, undefined, [w.booking]))?.sold).toEqual(oneLeft);
    expect((await scheduling.DELETE(event(w, 'DELETE'))).status).toBe(200);
    expect((await proposed(again)).n).toEqual([2 * perUnit]);
  });

  it('two earlier visits, one of them short, leave the third its exact share', async () => {
    const w = await world();
    await owner`update public.stk_items set units_per_stock_uom = 300, consumption_uom = 'mL' where id = ${w.A}`;
    await owner`update public.stk_consumption set qty_per_unit = 10 where org_id = ${w.org} and fin_product_id = ${w.PA}`;
    await accrueConsumption(w.ctx, { source: 'booking', sourceId: w.booking, finProductId: w.PA });
    const sale = await chargeOnSale(w, true, 3);
    const second = await sibling(w, sale.lineId);
    const third = await sibling(w, sale.lineId);
    await confirmAs(w, 10); // stored as 0.0333 of a box: 9.99 mL
    await owner`update public.stk_bins set qty = 0 where org_id = ${w.org} and item_id = ${w.A}`;
    await confirmAs(second, 10); // nothing left: another 9.99 mL missing
    expect(await proposed(third)).toEqual({
      n: [10],
      sold: { units: 3, usedElsewhere: { [w.A]: 20 } },
    });
  });

  it.each([
    ['0.125 per service', 0.125, 1],
    ['10 per service from a box of 300', 10, 300],
  ])('small quantities keep their exact remainder: %s', async (_case, perUnit, unitsPerBox) => {
    const w = await world();
    await owner`update public.stk_items set units_per_stock_uom = ${unitsPerBox}, consumption_uom = 'u' where id = ${w.A}`;
    await owner`update public.stk_consumption set qty_per_unit = ${perUnit} where org_id = ${w.org} and fin_product_id = ${w.PA}`;
    await accrueConsumption(w.ctx, { source: 'booking', sourceId: w.booking, finProductId: w.PA });
    const sale = await chargeOnSale(w, true, 2);
    const again = await sibling(w, sale.lineId);
    await confirmAs(w, perUnit);
    expect(await proposed(again)).toEqual({
      n: [perUnit],
      sold: { units: 2, usedElsewhere: { [w.A]: perUnit } },
    });
  });

  it('an edited sale is followed; a void sale, another service, an instalment or a package session is not', async () => {
    const w = await world();
    const { ticketId, lineId } = await chargeOnSale(w, true, 2);
    const set = (patch: postgres.Row) =>
      owner`update public.pos_ticket_lines set ${owner(patch)} where id = ${lineId}`;
    const today = { n: [1], sold: null };
    await set({ qty: 3 });
    expect((await proposed(w)).n).toEqual([3]);
    await set({ qty: 1 });
    expect(await proposed(w)).toEqual(today);
    await set({ qty: 2, fin_product_id: w.PB });
    expect(await proposed(w)).toEqual(today);
    await set({ fin_product_id: w.PA, plan_id: randomUUID() });
    expect(await proposed(w)).toEqual(today);
    await set({ plan_id: null, redemption_id: randomUUID() });
    expect(await proposed(w)).toEqual(today);
    await set({ redemption_id: null });
    expect((await proposed(w)).n).toEqual([2]);
    await owner`update public.pos_tickets set status = 'void' where id = ${ticketId}`;
    expect(await proposed(w)).toEqual(today);
  });

  it('a reservation already at the sold quantity, or set by hand, is not multiplied', async () => {
    const w = await world();
    const reserve = (qtyConsumption: number) =>
      accrueConsumption(w.ctx, {
        source: 'booking',
        sourceId: w.booking,
        finProductId: w.PA,
        lines: [{ itemId: w.A, qtyConsumption }],
      });
    await chargeOnSale(w, true, 2);
    await reserve(2); // what scheduling a sold line already reserves
    expect((await proposed(w)).n).toEqual([2]);
    await reserve(0.5);
    expect(await proposed(w)).toEqual({ n: [0.5], sold: { units: 2, usedElsewhere: {} } });
  });

  it('an untied second appointment keeps its own default', async () => {
    const w = await world();
    await chargeOnSale(w, true, 2);
    expect(await proposed(await sibling(w, null))).toEqual({ n: [1], sold: null });
  });
});

/** Three services of one visit: A, then B, then A again (two services share item A). */
async function visitWorld() {
  const w = await world();
  const groupId = randomUUID();
  await owner`update public.sched_bookings set metadata = metadata || ${owner.json({ groupId, groupSeq: 0, groupLength: 3 })} where id = ${w.booking}`;
  const add = async (seq: number, product: string, title: string) => {
    const [row] =
      await owner`insert into public.sched_bookings(org_id,uid,event_type_id,resource_id,start_time,end_time,status,title,product_id,metadata)
      select org_id, ${randomUUID()}, event_type_id, resource_id, start_time, end_time, 'accepted', ${title}, ${product},
        ${owner.json({ groupId, groupSeq: seq, groupLength: 3 })}
      from public.sched_bookings where id = ${w.booking} returning id`;
    const id = String(row!.id);
    await accrueConsumption(w.ctx, { source: 'booking', sourceId: id, finProductId: product });
    return id;
  };
  const second = await add(1, w.PB, 'Lips B');
  const third = await add(2, w.PA, 'Lips A again');
  return { ...w, ids: [w.booking, second, third] as [string, string, string] };
}
type Visit = Awaited<ReturnType<typeof visitWorld>>;
type Service = {
  bookingId: string;
  completionRevision?: string;
  lines: { itemId: string; qty: number; qtyConsumption: number }[] | null;
};

/** What the dialog sends for these services after reading each one. */
async function servicesOf(w: Visit, ids: readonly string[] = w.ids): Promise<Service[]> {
  return Promise.all(
    ids.map(async (id, i) => {
      const p = await preview({ ...w, booking: id }, undefined, ids.slice(0, i));
      return {
        bookingId: id,
        completionRevision: p?.completionRevision,
        lines: p?.accruals.length ? linesFrom(p, '') : null,
      };
    }),
  );
}
const postVisit = (w: Visit, services: Service[], route: Route = pos as Route, ctx?: CoreCtx) =>
  route.POST(event(w, 'POST', { services }, ctx));
const visitFacts = (w: Visit) => Promise.all(w.ids.map((id) => facts({ ...w, booking: id })));
const using = (service: Service, qty: number): Service => ({
  ...service,
  lines: service.lines!.map((l) => ({ ...l, qty, qtyConsumption: qty })),
});
const refusal = async (res: Response) => ({
  status: res.status,
  body: (await res.json()) as Record<string, unknown>,
});

describe('a visit whose sale was short of supplies against PostgreSQL', () => {
  /** The service uses 5 of A (and 1 of B when `both`). A bundle charged without an appointment
   *  issues at the sale: 2 of A are on the shelf, so 2 leave. The appointment is linked after. */
  async function soldShort(
    opts: {
      both?: boolean;
      aLeft?: number;
      goods?: boolean;
      session?: boolean;
      /** The same service sold twice: a second line that gets nothing. */
      twin?: boolean;
      /** The line already had its appointment when the sale posted, and lost it since. */
      linkedAtSale?: boolean;
    } = {},
  ) {
    const w = await world();
    await owner`delete from public.stk_accruals where source_id = ${w.booking}`;
    await owner`update public.stk_consumption set qty_per_unit = 5 where fin_product_id = ${w.PA}`;
    if (opts.both)
      await owner`insert into public.stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${w.org},${w.PA},${w.B},1)`;
    await accrueConsumption(w.ctx, { source: 'booking', sourceId: w.booking, finProductId: w.PA });
    if (!opts.session)
      await owner`insert into public.fin_product_components(org_id,bundle_product_id,child_product_id,qty)
        values (${w.org}, ${w.PA}, ${w.PB}, 1)`;
    const taken = 5 - (opts.aLeft ?? 2);
    if (taken > 0) {
      const e = await createEntry(
        w.ctx,
        { type: 'issue', lines: [{ itemId: w.A, qty: taken, fromWarehouseId: w.wh }] },
        actor(w.boss),
      );
      await submitEntry(w.ctx, e.id, actor(w.boss));
    }
    const sale = await chargeOnSale(w, Boolean(opts.linkedAtSale));
    if (opts.session)
      await owner`update public.pos_ticket_lines set redemption_id = ${randomUUID()} where id = ${sale.lineId}`;
    if (opts.twin)
      await owner`insert into public.pos_ticket_lines(org_id,ticket_id,kind,fin_product_id,description,qty,unit_price,total,line_no)
        values (${w.org},${sale.ticketId},'service',${w.PA},'Lips A',1,1150,1150,1)`;
    if (opts.goods) {
      const [p] =
        await owner`insert into public.fin_products(org_id,code,name,unit_price,kind) values (${w.org},'PG','PG',10,'product') returning id`;
      await owner`insert into public.stk_consumption(org_id,fin_product_id,item_id,qty_per_unit) values (${w.org},${p!.id},${w.A},2)`;
      await owner`insert into public.pos_ticket_lines(org_id,ticket_id,kind,fin_product_id,description,qty,unit_price,total,line_no)
        values (${w.org},${sale.ticketId},'product',${p!.id},'PG',1,10,10,1)`;
    }
    await owner`insert into public.stock_work_intents(org_id,source,source_id,revision,job_id,payload,state)
      values (${w.org},'pos',${sale.ticketId},${randomUUID()},'fixture',${owner.json({ kind: 'pos_post' })},'pending')`;
    await postTicketStock(w.ctx, sale.ticketId, actor(w.boss));
    if (opts.linkedAtSale)
      await owner`update public.pos_ticket_lines set booking_id = null where id = ${sale.lineId}`;
    await linkTicketLineToBooking(w.ctx, {
      ticketId: sale.ticketId,
      lineId: sale.lineId,
      bookingId: w.booking,
    });
    return { ...w, sale };
  }
  const left = async (w: World, item: string) =>
    Number(
      (
        await owner`select qty::float8 as q from public.stk_bins where org_id = ${w.org} and item_id = ${item}`
      )[0]!.q,
    );

  it('2 of 5 left with the sale: the visit completes, takes nothing twice and flags the other 3', async () => {
    const w = await soldShort();
    expect(await binQty(w)).toBe(0);
    await complete(w);
    expect((await facts(w)).status).toBe('completed');
    expect((await flag(w))?.items).toMatchObject([{ itemName: 'A', deducted: 0, missing: 3 }]);
    expect(await binQty(w)).toBe(0);
  });

  it('the shelf was filled before the visit: the other 3 leave, 5 in total, nothing is flagged', async () => {
    const w = await soldShort();
    await receive(w, w.A, 10);
    await complete(w);
    expect(await binQty(w)).toBe(7);
    expect(await flag(w)).toBeNull();
  });

  it('a supply that was out at the sale does not make the visit take the others again', async () => {
    const w = await soldShort({ both: true, aLeft: 0 });
    expect(await left(w, w.B)).toBe(4); // B left with the sale
    await receive(w, w.A, 10);
    await complete(w);
    expect(await left(w, w.B)).toBe(4);
    expect(await binQty(w)).toBe(5);
  });

  it('a package session: the dialog offers the other 3 and nothing of what left in full', async () => {
    const w = await soldShort({ both: true, session: true });
    const res = await (scheduling as Route).GET!(event(w, 'GET'));
    const shown = (await res.json()) as {
      accruals: { itemId: string; qtyConsumption: number }[];
      defaults: { itemId: string; qtyPerUnit: number }[];
    };
    expect(shown.accruals.map((a) => [a.itemId, a.qtyConsumption])).toEqual([[w.A, 3]]);
    expect(shown.defaults.find((d) => d.itemId === w.B)?.qtyPerUnit).toBe(0);
  });

  it.each(['the follow-up', 'the charged visit'])(
    'one sold treatment uses 5 in total over its visits, with %s completed first',
    async (first) => {
      const w = await soldShort();
      await receive(w, w.A, 10);
      const [b] =
        await owner`insert into public.sched_bookings(org_id,uid,event_type_id,resource_id,start_time,end_time,status,title,product_id,metadata)
          select org_id, ${randomUUID()}, event_type_id, resource_id, now() + interval '1 day', now() + interval '25 hours', 'accepted', 'Follow-up', product_id,
            ${owner.json({ followUpOf: { lineId: w.sale.lineId } })}
          from public.sched_bookings where id = ${w.booking} returning id`;
      const followUp = { ...w, booking: String(b!.id) };
      await accrueConsumption(w.ctx, {
        source: 'booking',
        sourceId: followUp.booking,
        finProductId: w.PA,
      });
      const visits = first === 'the follow-up' ? [followUp, w] : [w, followUp];
      for (const visit of visits) {
        const p = await preview(visit);
        const res = await scheduling.POST(
          event(visit, 'POST', { completionRevision: p?.completionRevision }),
        );
        expect(res.status).toBe(200);
      }
      // 2 left with the sale, 3 with the visits.
      expect(await binQty(w)).toBe(7);
    },
  );

  it('goods took the last units and the service was booked at the sale: a later visit takes all 5', async () => {
    for (const aLeft of [2, 1]) {
      const w = await soldShort({ goods: true, linkedAtSale: true, aLeft }); // the goods need 2
      await receive(w, w.A, 10);
      await complete(w);
      expect(await binQty(w)).toBe(5);
    }
  });

  it('the stock entry of the sale is cancelled and posted again: only its own part leaves again', async () => {
    const w = await soldShort();
    await receive(w, w.A, 10);
    await complete(w);
    const [sold] =
      await owner`select stock_entry_id as id from public.pos_tickets where id = ${w.sale.ticketId}`;
    await cancelEntry(w.ctx, String(sold!.id), actor(w.boss));
    await postTicketStock(w.ctx, w.sale.ticketId, actor(w.boss));
    expect(await binQty(w)).toBe(7);
  });

  it('the sale is voided and the completion undone: completing again takes all 5', async () => {
    const w = await soldShort();
    await receive(w, w.A, 10);
    await complete(w);
    await voidTicket(w.ctx, w.sale.ticketId, actor(w.boss));
    expect((await scheduling.DELETE(event(w, 'DELETE'))).status).toBe(200);
    expect(await binQty(w)).toBe(12);
    await complete(w);
    expect(await binQty(w)).toBe(7);
  });

  /** What the sale still says is missing of A, and whether its stock work is open. */
  async function onSale(w: World & { sale: { ticketId: string } }) {
    const [t] =
      await owner`select stock_warning as warning, (select state from public.stock_work_intents i
        where i.org_id = t.org_id and i.source = 'pos' and i.source_id = t.id::text) as work
      from public.pos_tickets t where id = ${w.sale.ticketId}`;
    const warning = t!.warning as {
      message: string;
      items: { requested: number; deducted: number }[];
    } | null;
    if (!warning) return { missing: 0, work: String(t!.work) };
    const [item] = warning.items;
    const missing = item!.requested - item!.deducted;
    expect(warning.message).toContain(`missing ${missing}`);
    return { missing, work: String(t!.work) };
  }
  const undo = async (w: World) =>
    expect((await scheduling.DELETE(event(w, 'DELETE'))).status).toBe(200);

  it('the visit clears its units from the warning of the sale, and undoing it brings them back', async () => {
    const w = await soldShort();
    expect(await onSale(w)).toEqual({ missing: 3, work: 'blocked' });
    await receive(w, w.A, 10);
    await complete(w);
    expect(await onSale(w)).toEqual({ missing: 0, work: 'settled' });
    await undo(w);
    expect(await onSale(w)).toEqual({ missing: 3, work: 'blocked' });
    // The paid line went back to the tray: linked again, it still knows that 2 left with the sale.
    const next = { ...w, booking: randomUUID() };
    await owner`insert into public.sched_bookings(id,org_id,uid,event_type_id,resource_id,start_time,end_time,status,title,product_id)
      select ${next.booking}, org_id, ${randomUUID()}, event_type_id, resource_id, start_time, end_time, 'accepted', title, product_id
      from public.sched_bookings where id = ${w.booking}`;
    await linkTicketLineToBooking(w.ctx, { ...w.sale, bookingId: next.booking });
    await complete(next);
    expect(await binQty(w)).toBe(7);
    expect(await onSale(w)).toEqual({ missing: 0, work: 'settled' });
  });

  it('a visit that takes 1 of the 3 leaves 2 on the warning, and resolving the visit changes nothing there', async () => {
    const w = await soldShort();
    await receive(w, w.A, 1);
    await complete(w);
    expect(await onSale(w)).toEqual({ missing: 2, work: 'blocked' });
    expect((await close(w)).status).toBe(200);
    expect(await onSale(w)).toEqual({ missing: 2, work: 'blocked' });
    await undo(w);
    expect(await onSale(w)).toEqual({ missing: 3, work: 'blocked' });
  });

  it('a second line short of the same supply stays on the warning', async () => {
    const w = await soldShort({ twin: true });
    expect(await onSale(w)).toEqual({ missing: 8, work: 'blocked' });
    await receive(w, w.A, 10);
    await complete(w);
    expect(await onSale(w)).toEqual({ missing: 5, work: 'blocked' });
    await undo(w);
    expect(await onSale(w)).toEqual({ missing: 8, work: 'blocked' });
  });

  it('an older short sale is cleared only when it sold nothing else', async () => {
    for (const [twin, missing] of [
      [false, 0],
      [true, 8],
    ] as const) {
      const w = await soldShort({ twin });
      await owner`update public.pos_tickets set stock_warning = stock_warning #- '{items,0,lines}' where id = ${w.sale.ticketId}`;
      await receive(w, w.A, 10);
      await complete(w);
      expect((await onSale(w)).missing).toBe(missing);
    }
  });

  it('undoing the visit returns only what the visit took', async () => {
    const w = await soldShort();
    await receive(w, w.A, 10);
    await complete(w);
    expect((await scheduling.DELETE(event(w, 'DELETE'))).status).toBe(200);
    expect(await binQty(w)).toBe(10);
  });

  it('goods sold beside the service got the last units: the visit takes all it needs', async () => {
    const w = await soldShort({ goods: true });
    const [sold] = await owner`select stock_warning->'items' as items from public.pos_tickets
      where id = ${w.sale.ticketId}`;
    expect(sold!.items).toMatchObject([{ deducted: 2, requested: 7 }]);
    await receive(w, w.A, 10);
    await complete(w);
    expect(await binQty(w)).toBe(5);
  });

  it('voiding the sale before the visit reserves the whole service again', async () => {
    const w = await soldShort();
    const reserved = async () =>
      (
        await owner`select qty::float8 as q from public.stk_accruals where source_id = ${w.booking} and status = 'open'`
      ).map((r) => r.q);
    expect(await reserved()).toEqual([3]);
    await voidTicket(w.ctx, w.sale.ticketId, actor(w.boss));
    expect(await reserved()).toEqual([5]);
    expect(await binQty(w)).toBe(2);
  });

  it('voiding the sale after the visit flags the part that came back', async () => {
    const w = await soldShort();
    await complete(w);
    await voidTicket(w.ctx, w.sale.ticketId, actor(w.boss));
    expect((await flag(w))?.items).toMatchObject([{ itemName: 'A', needed: 5, missing: 5 }]);
    expect(await binQty(w)).toBe(2);
  });

  it('a sale that issued everything still leaves nothing to the visit', async () => {
    const w = await soldShort({ aLeft: 5 });
    await complete(w);
    expect(await flag(w)).toBeNull();
    expect((await facts(w)).entries).toEqual([]);
  });
});

describe('complete a whole visit against PostgreSQL', () => {
  it('one request completes every service: one status log and one issue each', async () => {
    const w = await visitWorld();
    const res = await postVisit(w, await servicesOf(w));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, stockWarning: null });
    const done = (product: string, item: string) => ({
      status: 'completed',
      productId: product,
      completedLogs: 1,
      entries: ['submitted'],
      ledger: [[item, -1]],
      openItems: [],
    });
    expect(await visitFacts(w)).toEqual([done(w.PA, w.A), done(w.PB, w.B), done(w.PA, w.A)]);
    expect(await binQty(w)).toBe(3);
  });

  it('a failure in the middle changes nothing', async () => {
    const w = await visitWorld();
    const before = await visitFacts(w);
    const services = await servicesOf(w);
    // The second service's stock entry fails; the first one was already written in the transaction.
    await owner.unsafe(`create or replace function public.cmp_injected_failure() returns trigger
      language plpgsql as $$ begin raise exception 'injected failure'; end $$`);
    await owner.unsafe(`create trigger cmp_injected_failure before insert on public.stk_entries
      for each row when (new.org_id = '${w.org}' and new.metadata->>'sourceId' = '${w.ids[1]}')
      execute function public.cmp_injected_failure()`);
    try {
      await expect(postVisit(w, services)).rejects.toThrow();
    } finally {
      await owner.unsafe('drop trigger cmp_injected_failure on public.stk_entries');
    }
    expect(await visitFacts(w)).toEqual(before);
    expect(await binQty(w)).toBe(5);
    // The rollback left the same facts, so the same confirmation still works.
    expect((await postVisit(w, services)).status).toBe(200);
  });

  it('a short service completes with the visit, exactly as it would alone, and is named', async () => {
    const w = await visitWorld();
    const [a, b, again] = (await servicesOf(w)) as [Service, Service, Service];
    // 5 on hand: 3 + 3 fits neither together, though each fits alone.
    const services = [using(a, 3), b, using(again, 3)];
    const res = await postVisit(w, services);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      stockWarning: { code: 'negative_stock' },
      stockWarnings: [
        {
          bookingId: w.ids[2],
          code: 'negative_stock',
          items: [{ itemName: 'A', needed: 3, left: 2, deducted: 2 }],
        },
      ],
    });
    const [first, second, third] = await visitFacts(w);
    expect([first, second, third].map((f) => [f!.status, f!.entries, f!.ledger])).toEqual([
      ['completed', ['submitted'], [[w.A, -3]]],
      ['completed', ['submitted'], [[w.B, -1]]],
      ['completed', ['submitted'], [[w.A, -2]]],
    ]);
    expect(await binQty(w)).toBe(0);
    // Only the second taker is short: the first one got everything it needed.
    expect(await flag(w)).toBeNull();
    expect(await flag({ ...w, booking: w.ids[2] })).not.toBeNull();

    // The same shortage on a single appointment leaves the same facts.
    const alone = await world();
    expect((await use(alone, { [alone.A]: 8 })).stockWarning).toMatchObject({
      items: [{ needed: 8, left: 5, deducted: 5 }],
    });
    expect(await facts(alone)).toMatchObject({
      status: 'completed',
      completedLogs: 1,
      entries: ['submitted'],
      ledger: [[alone.A, -5]],
      openItems: [],
    });

    // The same request again is refused; reloaded and confirmed again, nothing more leaves.
    expect((await postVisit(w, services)).status).toBe(409);
    await receive(w, w.A, 10);
    const retry = await postVisit(w, await servicesOf(w));
    expect(await retry.json()).toMatchObject({ stockWarnings: [{ bookingId: w.ids[2] }] });
    expect(await visitFacts(w)).toEqual([first, second, third]);
    expect(await binQty(w)).toBe(10);
  });

  it('any other stock error refuses the whole visit', async () => {
    const w = await visitWorld();
    const before = await visitFacts(w);
    const services = await servicesOf(w);
    await owner`update public.stk_warehouses set archived_at = now() where org_id = ${w.org}`;
    expect(await refusal(await postVisit(w, services))).toMatchObject({
      status: 409,
      body: {
        error: 'completion_blocked',
        bookingId: w.ids[0],
      },
    });
    expect(await visitFacts(w)).toEqual(before);
    expect(await binQty(w)).toBe(5);
  });

  it('a service that changed, was cancelled or belongs elsewhere refuses the whole visit', async () => {
    const w = await visitWorld();
    const services = await servicesOf(w);
    const first = await facts(w);
    await owner`update public.sched_bookings set updated_at = now() where id = ${w.ids[2]}`;
    expect(await refusal(await postVisit(w, services))).toMatchObject({
      status: 409,
      body: { error: 'completion_stale', bookingId: w.ids[2] },
    });
    await owner`update public.sched_bookings set status = 'cancelled' where id = ${w.ids[2]}`;
    expect(await refusal(await postVisit(w, await servicesOf(w)))).toMatchObject({
      status: 409,
      body: { error: 'invalid_transition', bookingId: w.ids[2] },
    });
    const other = await world();
    const foreign = await preview(other);
    expect(
      await refusal(
        await postVisit(w, [
          ...(await servicesOf(w, w.ids.slice(0, 2))),
          {
            bookingId: other.booking,
            completionRevision: foreign?.completionRevision,
            lines: null,
          },
        ]),
      ),
    ).toMatchObject({
      status: 409,
      body: { error: 'completion_stale', bookingId: other.booking },
    });
    expect(await facts(w)).toEqual(first);
    // Without the cancelled service the rest completes, and that one stays cancelled.
    expect((await postVisit(w, await servicesOf(w, w.ids.slice(0, 2)))).status).toBe(200);
    expect((await visitFacts(w)).map((f) => f.status)).toEqual([
      'completed',
      'completed',
      'cancelled',
    ]);
  });

  it('a double click and a late retry complete and deduct once', async () => {
    const w = await visitWorld();
    const services = await servicesOf(w);
    const results = await Promise.all([
      postVisit(w, services, pos as Route, ctxFor(w.org, w.boss)),
      // The same services in the opposite order: ascending locks, so no deadlock.
      postVisit(w, services.toReversed(), scheduling as Route, ctxFor(w.org, w.boss)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await postVisit(w, services)).status).toBe(409);
    // Reloaded after a lost answer and confirmed again: every service already has its issue.
    expect((await postVisit(w, await servicesOf(w))).status).toBe(200);
    const all = await visitFacts(w);
    expect(all.map((f) => [f.completedLogs, f.entries])).toEqual(
      w.ids.map(() => [1, ['submitted']]),
    );
    expect(await binQty(w)).toBe(3);
  });

  it('a service completed short before keeps its own issue, and undo works for one service', async () => {
    const w = await visitWorld();
    const [only] = (await servicesOf(w, [w.ids[0]])) as [Service];
    const short = await postVisit(w, [using(only, 8)]);
    expect(short.status).toBe(200);
    expect(await short.json()).toMatchObject({ stockWarning: { code: 'negative_stock' } });
    await receive(w, w.A, 5);
    // In the visit it keeps its flag and takes nothing more; the other two complete.
    const res = await postVisit(w, await servicesOf(w));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ stockWarnings: [{ bookingId: w.ids[0] }] });
    expect((await visitFacts(w)).map((f) => [f.status, f.completedLogs, f.entries])).toEqual(
      w.ids.map(() => ['completed', 1, ['submitted']]),
    );
    expect(await binQty(w)).toBe(4);
    const undone = await scheduling.DELETE(event({ ...w, booking: w.ids[2] }, 'DELETE'));
    expect(await undone.json()).toMatchObject({ outcome: 'slot', stock: 'returned' });
    expect((await visitFacts(w)).map((f) => f.status)).toEqual([
      'completed',
      'completed',
      'accepted',
    ]);
    expect(await binQty(w)).toBe(5);
  });

  it('an older draft that cannot post for another reason refuses the visit it is retried with', async () => {
    const w = await visitWorld();
    await owner`update public.sched_bookings set status = 'completed' where id = ${w.ids[0]}`;
    const [old] =
      await owner`insert into public.stk_warehouses(org_id,name) values (${w.org},'Old') returning id`;
    await createEntry(
      w.ctx,
      {
        type: 'issue',
        lines: [{ itemId: w.A, qty: 1, fromWarehouseId: String(old!.id) }],
        metadata: { source: 'booking', sourceId: w.ids[0] },
      },
      actor(w.boss),
    );
    await owner`update public.stk_warehouses set archived_at = now() where id = ${old!.id}`;
    const before = await visitFacts(w);
    const res = await postVisit(w, await servicesOf(w));
    expect(await refusal(res)).toMatchObject({
      status: 409,
      body: { error: 'completion_blocked', bookingId: w.ids[0] },
    });
    expect(await visitFacts(w)).toEqual(before);
    // The draft was not touched: it posts once its warehouse is back.
    await owner`update public.stk_warehouses set archived_at = null where id = ${old!.id}`;
    await owner`insert into public.stk_bins(org_id,item_id,warehouse_id,qty,valuation_rate) values (${w.org},${w.A},${old!.id},1,10)`;
    expect((await postVisit(w, await servicesOf(w))).status).toBe(200);
    expect((await visitFacts(w)).map((f) => f.entries)).toEqual(w.ids.map(() => ['submitted']));
  });

  it('one status for the visit completes every service or none', async () => {
    const w = await visitWorld();
    await owner`delete from public.stk_consumption where org_id = ${w.org}`;
    await owner`delete from public.stk_accruals where org_id = ${w.org}`;
    const before = await visitFacts(w);
    const complete = async () => groupRoute.POST(event(w, 'POST', { status: 'completed' }));
    await owner.unsafe(`create or replace function public.cmp_injected_failure() returns trigger
      language plpgsql as $$ begin raise exception 'injected failure'; end $$`);
    await owner.unsafe(`create trigger cmp_injected_failure before update on public.sched_bookings
      for each row when (new.id = '${w.ids[1]}') execute function public.cmp_injected_failure()`);
    try {
      expect(
        await complete().then(
          (r) => r.status,
          (e: { status: number }) => e.status,
        ),
      ).toBe(400);
    } finally {
      await owner.unsafe('drop trigger cmp_injected_failure on public.sched_bookings');
    }
    expect(await visitFacts(w)).toEqual(before);
    expect((await complete()).status).toBe(200);
    expect((await visitFacts(w)).map((f) => f.status)).toEqual(w.ids.map(() => 'completed'));
  });

  /** The first service is charged with `qty`; the third is a follow-up of that same sale line. */
  async function sharedSale(qty: number) {
    const w = await visitWorld();
    const { lineId } = await chargeOnSale(w, true, qty);
    await owner`update public.sched_bookings
      set metadata = metadata || ${owner.json({ followUpOf: { lineId } })} where id = ${w.ids[2]}`;
    return w;
  }
  /** Zero rows are dropped by the dialog. */
  const confirmed = (services: Service[]) =>
    services.map((s) => ({ ...s, lines: s.lines?.filter((l) => l.qty > 0) ?? null }));

  it.each([
    ['2 sold, rows confirmed', 2, false, false],
    ['2 sold, as proposed without rows', 2, true, false],
    ['2 sold, the follow-up first', 2, false, true],
    ['1 sold, as proposed without rows', 1, true, false],
  ])('services sharing one sale deduct it once: %s', async (_case, qty, bare, followUpFirst) => {
    const w = await sharedSale(qty);
    const ids = followUpFirst ? w.ids.toReversed() : w.ids;
    const services = await servicesOf(w, ids);
    expect(services.map((s) => s.lines?.map((l) => l.qty))).toEqual([[qty], [1], [0]]);
    const res = await postVisit(
      w,
      bare ? services.map((s) => ({ ...s, lines: null })) : confirmed(services),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ stockWarning: null });
    const all = await visitFacts(w);
    expect(all.map((f) => [f.status, f.openItems])).toEqual(w.ids.map(() => ['completed', []]));
    expect(await binQty(w)).toBe(5 - qty);
  });

  it.each([
    ['the first service first', false],
    ['the follow-up first', true],
  ])('a follow-up charged by its own line keeps its own unit: %s', async (_case, followUpFirst) => {
    const w = await sharedSale(2);
    await owner`insert into public.pos_ticket_lines(org_id,ticket_id,kind,fin_product_id,booking_id,description,qty,unit_price,total)
      select org_id, ticket_id, kind, fin_product_id, ${w.ids[2]}, 'Lips A again', 1, unit_price, unit_price
      from public.pos_ticket_lines where booking_id = ${w.ids[0]}`;
    const ids = followUpFirst ? w.ids.toReversed() : w.ids;
    const res = await postVisit(w, confirmed(await servicesOf(w, ids)));
    expect(res.status).toBe(200);
    expect(await binQty(w)).toBe(2); // 5 - 3 sold
  });

  it.each([
    ['the first service first', false],
    ['the follow-up first', true],
  ])(
    'a service without a reservation, confirmed without rows, leaves its units to the follow-up: %s',
    async (_case, followUpFirst) => {
      const w = await sharedSale(2);
      await owner`delete from public.stk_accruals where source_id = ${w.ids[0]}`;
      const ids = followUpFirst ? w.ids.toReversed() : w.ids;
      access.stock = false; // this person sees no rows, so none are sent
      try {
        const services = await servicesOf(w, ids);
        expect(services.map((s) => s.lines)).toEqual([null, null, null]);
        expect((await postVisit(w, services)).status).toBe(200);
      } finally {
        access.stock = true;
      }
      expect(await binQty(w)).toBe(3); // 5 - 2 sold
    },
  );

  it('fewer on the shelf than sold: the visit completes, names the service and proposes no more', async () => {
    const w = await sharedSale(2);
    await owner`update public.stk_bins set qty = 1 where org_id = ${w.org} and item_id = ${w.A}`;
    const res = await postVisit(w, confirmed(await servicesOf(w)));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      stockWarnings: [
        {
          bookingId: w.ids[0],
          code: 'negative_stock',
          items: [{ needed: 2, left: 1, deducted: 1, missing: 1 }],
        },
      ],
    });
    expect((await visitFacts(w)).map((f) => [f.status, f.entries])).toEqual([
      ['completed', ['submitted']],
      ['completed', ['submitted']],
      ['completed', []],
    ]);
    // Both units are counted once, not again as a service still to complete.
    expect((await preview({ ...w, booking: w.ids[2] }, undefined, [w.ids[0]]))?.sold).toEqual({
      units: 2,
      usedElsewhere: { [w.A]: 2 },
    });
  });
});
