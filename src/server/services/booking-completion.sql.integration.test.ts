import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const access = vi.hoisted(() => ({ stockView: true }));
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
    capabilities: { can: () => access.stockView },
  }),
  agentActor: async (id: string) => ({ id, name: 'Agent' }),
}));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/rbac.service', () => ({
  hasOrgCapability: async () => access.stockView,
  shouldMaskSensitive: async () => false,
}));

import type { CoreCtx } from '$server/auth/core-ctx';
import { createEntry, submitEntry } from './stock.service';
import { accrueConsumption } from './stock-accruals.service';
import * as scheduling from '../../routes/api/scheduling/bookings/[id]/complete/+server';
import * as pos from '../../routes/api/pos/appointments/[id]/complete/+server';
import * as gateway from '../../routes/api/gateway/actions/booking-complete/+server';
import * as bookingRoute from '../../routes/api/scheduling/bookings/[id]/+server';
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

  it('insufficient stock still completes with exactly one draft and a warning; a fresh preview retries that draft', async () => {
    const w = await world();
    const p = await preview(w);
    const res = await scheduling.POST(
      event(w, 'POST', {
        completionRevision: p?.completionRevision,
        lines: [{ itemId: w.A, qty: 8, qtyConsumption: 8 }], // only 5 in stock
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stockWarning: { code: string } | null };
    expect(body.stockWarning?.code).toBeTruthy();
    let f = await facts(w);
    expect(f).toMatchObject({
      status: 'completed',
      completedLogs: 1,
      entries: ['draft'],
      ledger: [],
    });
    const restock = await createEntry(
      w.ctx,
      { type: 'receipt', lines: [{ itemId: w.A, qty: 10, rate: 10, toWarehouseId: w.wh }] },
      actor(w.boss),
    );
    await submitEntry(w.ctx, restock.id, actor(w.boss));
    // The old revision no longer matches (status + draft changed): refuse, then resume after preview.
    const stale = await scheduling.POST(
      event(w, 'POST', { completionRevision: p?.completionRevision }),
    );
    expect(stale.status).toBe(409);
    const again = await preview(w);
    const retry = await scheduling.POST(
      event(w, 'POST', { completionRevision: again?.completionRevision }),
    );
    expect(retry.status).toBe(200);
    f = await facts(w);
    expect(f).toMatchObject({ status: 'completed', completedLogs: 1, entries: ['submitted'] });
    expect(f.ledger).toEqual([[w.A, -8]]);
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

  it('charged after a short-stock completion: the draft is cancelled and its reservation released', async () => {
    const w = await world();
    const p = await preview(w);
    const short = await scheduling.POST(
      event(w, 'POST', {
        completionRevision: p?.completionRevision,
        lines: [{ itemId: w.A, qty: 8, qtyConsumption: 8 }],
      }),
    );
    expect(short.status).toBe(200);
    expect(await facts(w)).toMatchObject({
      status: 'completed',
      entries: ['draft'],
      openItems: [w.A],
    });
    await chargeOnSale(w);
    const res = await scheduling.DELETE(event(w, 'DELETE'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: 'tray', stock: 'none' });
    expect(await facts(w)).toMatchObject({
      status: 'cancelled',
      entries: ['cancelled'],
      ledger: [],
      openItems: [],
    });
    expect(await binQty(w)).toBe(5);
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
    await confirmAs(w, 1);
    expect((await facts(w)).entries).toEqual(['draft']);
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
          detail: { item: 'A', onHand: 2, requested: 3 },
        },
      ],
    });
    const [first, second, third] = await visitFacts(w);
    expect([first, second].map((f) => [f!.status, f!.entries])).toEqual([
      ['completed', ['submitted']],
      ['completed', ['submitted']],
    ]);
    expect(await binQty(w)).toBe(2);

    // The same shortage on a single appointment leaves the same facts.
    const alone = await world();
    const p = await preview(alone);
    const single = await scheduling.POST(
      event(alone, 'POST', {
        completionRevision: p?.completionRevision,
        lines: linesFrom(p, alone.A).map((l) => ({ ...l, qty: 8, qtyConsumption: 8 })),
      }),
    );
    expect(single.status).toBe(200);
    const lone = await facts(alone);
    expect(lone).toMatchObject({ status: 'completed', completedLogs: 1, entries: ['draft'] });
    expect({ ...third, productId: null, openItems: third!.openItems.length }).toEqual({
      ...lone,
      productId: null,
      openItems: lone.openItems.length,
    });

    // The same request again is refused; reloaded and confirmed again, only the draft is retried.
    expect((await postVisit(w, services)).status).toBe(409);
    const retry = await postVisit(w, await servicesOf(w));
    expect(await retry.json()).toMatchObject({ stockWarnings: [{ bookingId: w.ids[2] }] });
    expect(await visitFacts(w)).toEqual([first, second, third]);
    expect(await binQty(w)).toBe(2);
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
        reason: 'warehouse_archived',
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

  it('a service completed before keeps its own issue or draft, and undo works for one service', async () => {
    const w = await visitWorld();
    // Alone, a shortage still completes the service with a draft and a warning.
    const [only] = (await servicesOf(w, [w.ids[0]])) as [Service];
    const short = await postVisit(w, [using(only, 8)]);
    expect(short.status).toBe(200);
    expect(await short.json()).toMatchObject({ stockWarning: { code: 'negative_stock' } });
    // In the visit its draft is retried and stays a warning; the other two complete.
    const res = await postVisit(w, await servicesOf(w));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ stockWarning: { code: 'negative_stock' } });
    expect((await visitFacts(w)).map((f) => [f.status, f.completedLogs, f.entries])).toEqual([
      ['completed', 1, ['draft']],
      ['completed', 1, ['submitted']],
      ['completed', 1, ['submitted']],
    ]);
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
      access.stockView = false; // this person sees no rows, so none are sent
      try {
        const services = await servicesOf(w, ids);
        expect(services.map((s) => s.lines)).toEqual([null, null, null]);
        expect((await postVisit(w, services)).status).toBe(200);
      } finally {
        access.stockView = true;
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
        { bookingId: w.ids[0], code: 'negative_stock', detail: { onHand: 1, requested: 2 } },
      ],
    });
    expect((await visitFacts(w)).map((f) => [f.status, f.entries])).toEqual([
      ['completed', ['draft']],
      ['completed', ['submitted']],
      ['completed', []],
    ]);
    // The waiting draft is counted once, not again as a service still to complete.
    expect((await preview({ ...w, booking: w.ids[2] }, undefined, [w.ids[0]]))?.sold).toEqual({
      units: 2,
      usedElsewhere: { [w.A]: 2 },
    });
  });
});
