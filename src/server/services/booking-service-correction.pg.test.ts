import '$server/test-utils/stock-work-unit-boundary';
import { emptyStockCostProjectionSql } from '$server/test-utils/stock-cost-empty-projection';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, is, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, type AnyPgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';
import { lockStockWrite } from './stock.service';
import { applyCheckoutBookingServiceChangesInTx } from './pos/booking-service-change';
import { appModules } from '$server/db/pg-modules-schema';
import { docAuditLog } from '$server/db/pg-activity-schema';
import { finProductComponents, finProducts, finSettings } from '$server/db/pg-finance-schema';
import {
  orgLockEvents,
  orgLockPolicy,
  orgRecordLocks,
} from '$server/db/pg-org-integrations-schema';
import {
  posEmissions,
  posPayments,
  posPeriodLocks,
  posSettings,
  posTicketLines,
  posTickets,
} from '$server/db/pg-pos-schema';
import {
  schedBookings,
  schedBookingProducts,
  schedBookingStatusLog,
  schedEventTypes,
} from '$server/db/pg-scheduling-schema';
import { crmContacts } from '$server/db/pg-crm-schema';
import {
  stkAccruals,
  stkBins,
  stkCheckpointSkips,
  stkConsumption,
  stkCorrections,
  stkCountLines,
  stkCounts,
  stkEntries,
  stkEntryLines,
  stkItemComponents,
  stkItems,
  stkLedger,
  stkWarehouses,
} from '$server/db/pg-schema/stock';

const authority = vi.hoisted(() => ({ edit: true, manage: false, create: true }));
vi.mock('$server/db/pg-client', () => ({
  getOrgTransactionDb: (db: ReturnType<typeof drizzle>) => ({
    transaction: (run: (tx: unknown) => Promise<unknown>) =>
      db.transaction((tx) =>
        run(
          new Proxy(tx, {
            get(source, key, receiver) {
              // Production uses postgres.js, whose raw execute returns the rows
              // directly. PGlite's raw execute adds a driver-specific envelope.
              if (key === 'execute')
                return async (...args: Parameters<typeof tx.execute>) =>
                  (await source.execute(...args)).rows;
              return Reflect.get(source, key, receiver);
            },
          }),
        ),
      ),
  }),
}));
vi.mock('./naming-series', () => ({ nextSerialId: async () => 'STE-SPEC149' }));
vi.mock('$server/events/emit', () => ({ emitHubEvent: async () => {} }));
vi.mock('./rbac.service', async (load) => {
  const rbac = await load<typeof import('./rbac.service')>();
  const snapshot = async () => ({
    capabilities: {
      can: (module: string, action: string) =>
        module === 'pos' && action === 'create'
          ? authority.create
          : module === 'scheduling' && action === 'edit'
            ? authority.edit
            : module === 'stock' && action === 'manage' && authority.manage,
    },
  });
  return {
    ...rbac,
    resolveFreshOperatorCapabilitiesForWriteInTransaction: snapshot,
    resolveFreshCapabilitiesReadOnlyInTransaction: snapshot,
  };
});
import {
  applyBookingServiceCorrection,
  getBookingServiceCorrectionHint,
  previewBookingServiceCorrection,
} from './booking-service-correction.service';
import { updateBooking } from './scheduling-bookings.service';

// One embedded PostgreSQL fixture, built from current column contracts rather
// than applying repository migrations. No application DB, network or deploy.
const client = new PGlite();
const db = drizzle(client);
const dialect = new PgDialect();
const tables = [
  appModules,
  crmContacts,
  docAuditLog,
  finProductComponents,
  finProducts,
  finSettings,
  orgLockEvents,
  orgLockPolicy,
  orgRecordLocks,
  posEmissions,
  posPayments,
  posPeriodLocks,
  posSettings,
  posTicketLines,
  posTickets,
  schedBookings,
  schedBookingProducts,
  schedBookingStatusLog,
  schedEventTypes,
  stkAccruals,
  stkBins,
  stkCheckpointSkips,
  stkConsumption,
  stkCorrections,
  stkCountLines,
  stkCounts,
  stkEntries,
  stkEntryLines,
  stkItemComponents,
  stkItems,
  stkLedger,
  stkWarehouses,
];

const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
function fixtureDdl(table: AnyPgTable): string {
  const { name, columns } = getTableConfig(table);
  const fields = columns.map((c) => {
    const type = c.getSQLType();
    const value: unknown = c.default;
    const defaultExpr = is(value, SQL)
      ? dialect.sqlToQuery(value).sql
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : typeof value === 'string'
          ? literal(value)
          : value != null && type === 'jsonb'
            ? literal(JSON.stringify(value)) + '::jsonb'
            : '';
    return (
      '"' +
      c.name +
      '" ' +
      type +
      (c.primary ? ' primary key' : '') +
      (defaultExpr ? ' default ' + defaultExpr : '')
    );
  });
  // Do not hand-port unrelated FK graphs into the local fixture. Exact
  // ownership, history, amount bytes, on-conflict identities and atomicity
  // are asserted on this transaction, while native CI owns full DDL/RLS.
  const orgScope = columns.some((c) => c.name === 'org_id')
    ? `
    alter table "${name}" enable row level security;
    create policy fixture_org on "${name}" to app_ledger
      using (org_id = current_setting('app.current_org_id', true))
      with check (org_id = current_setting('app.current_org_id', true));`
    : '';
  return `create table "${name}" (${fields.join(', ')}); ${orgScope}`;
}

beforeAll(async () => {
  await client.exec('create role app_ledger');
  for (const table of tables) await client.exec(fixtureDdl(table));
  await client.exec(`
    create unique index fixture_bin on stk_bins (org_id,item_id,warehouse_id);
    create unique index fixture_live_accrual on stk_accruals (org_id,source,source_id,item_id);
    create unique index fixture_operation on stk_corrections (org_id,operation_key);
    create function public.pos_advisory_key_v1(text,text,text,text) returns bigint
      language sql immutable as 'select hashtextextended(concat_ws(''|'', $1,$2,$3,$4), 0)';
    ${emptyStockCostProjectionSql}
    grant usage on schema public to app_ledger;
    grant select, insert, update, delete on all tables in schema public to app_ledger;
    revoke update, delete on stk_ledger, stk_corrections from app_ledger;
    grant usage on all sequences in schema public to app_ledger;`);
}, 30_000);
afterAll(() => client.close());
beforeEach(async () => {
  authority.edit = true;
  authority.manage = false;
  authority.create = true;
  await client.exec('truncate ' + tables.map((table) => getTableConfig(table).name).join(','));
});

const org = 'spec149-fixture';
const profile = randomUUID();
const ctx = { db: db as unknown as CoreCtx['db'], tenantId: org, profileId: profile };
const actor = { id: profile, name: 'Synthetic scheduler' };
const one = <T>(sql: string, values: unknown[] = []) =>
  client.query<T>(sql, values).then(({ rows }) => rows[0]);
async function world(
  options: {
    link?: 'unlinked' | 'original' | 'replacement';
    replacement?: 'accepted' | 'completed';
    hoursAgo?: number;
    fromStatus?: string;
    targetUnit?: string;
  } = {},
) {
  const ids = {
    old: randomUUID(),
    target: randomUUID(),
    oldEt: randomUUID(),
    targetEt: randomUUID(),
    oldItem: randomUUID(),
    targetItem: randomUUID(),
    warehouse: randomUUID(),
    booking: randomUUID(),
    replacement: randomUUID(),
    entry: randomUUID(),
    party: randomUUID(),
    resource: randomUUID(),
    group: randomUUID(),
    sale: randomUUID(),
    line: randomUUID(),
    shift: randomUUID(),
  };
  const start = new Date(Date.now() - (options.hoursAgo ?? 1) * 3_600_000);
  await client.query("insert into fin_settings (org_id,timezone) values ($1,'America/Lima')", [
    org,
  ]);
  const {
    old,
    target,
    oldEt,
    targetEt,
    oldItem,
    targetItem,
    warehouse,
    booking,
    replacement,
    entry,
    party,
    resource,
    group,
    sale,
    line,
    shift,
  } = ids;
  await client.query(
    `insert into fin_products (id,org_id,code,name,unit_price) values
    ($1,$3,'FROM','Old service',900),($2,$3,'TARGET','Target service',$4)`,
    [old, target, org, options.targetUnit ?? '900'],
  );
  await client.query(
    `insert into sched_event_types (id,org_id,title,product_id)
    values ($1,$3,'Old title',$4),($2,$3,'Target title',$5)`,
    [oldEt, targetEt, org, old, target],
  );
  await client.query(
    `insert into sched_bookings (id,org_id,start_time,end_time,resource_id,event_type_id,product_id,status,title,party_id,metadata)
    values ($1,$2,$3,$3,$4,$5,$6,$7,'Original appointment',$8,$9)`,
    [
      booking,
      org,
      start,
      resource,
      oldEt,
      old,
      options.fromStatus ?? 'completed',
      party,
      JSON.stringify({ groupId: group, groupSeq: 0 }),
    ],
  );
  if (options.replacement)
    await client.query(
      `insert into sched_bookings (id,org_id,start_time,end_time,resource_id,event_type_id,product_id,status,title,party_id,metadata)
    values ($1,$2,$3,$3,$4,$5,$6,$7,'Replacement appointment',$8,$9)`,
      [
        replacement,
        org,
        start,
        resource,
        targetEt,
        target,
        options.replacement,
        party,
        JSON.stringify({ groupId: group, groupSeq: 1 }),
      ],
    );
  await client.query('insert into stk_warehouses (id,org_id,is_default) values ($1,$2,true)', [
    warehouse,
    org,
  ]);
  await client.query(
    `insert into stk_items (id,org_id,code,name) values
    ($1,$3,'FROM','Old supply'),($2,$3,'TARGET','Target supply')`,
    [oldItem, targetItem, org],
  );
  await client.query(
    `insert into stk_consumption (org_id,fin_product_id,item_id,qty_per_unit)
    values ($1,$2,$3,1),($1,$4,$5,1)`,
    [org, old, oldItem, target, targetItem],
  );
  await client.query(
    `insert into stk_bins (org_id,item_id,warehouse_id,qty,valuation_rate)
    values ($1,$2,$3,9,10),($1,$4,$3,$5,30)`,
    [org, oldItem, warehouse, targetItem, options.replacement === 'completed' ? 9 : 10],
  );
  const seed = async (id: string, book: string, product: string, item: string, status: string) => {
    const completed = status === 'completed';
    if (completed) {
      await client.query(
        `insert into stk_entries (id,org_id,type,status,metadata,party_id,posted_at)
        values ($1,$2,'issue','submitted',$3,$4,$5)`,
        [
          id,
          org,
          JSON.stringify({ source: 'booking', sourceId: book, finProductId: product, quantity: 1 }),
          party,
          start,
        ],
      );
      await client.query(
        `insert into stk_ledger (org_id,entry_id,item_id,warehouse_id,qty_delta,qty_after,valuation_rate,value_delta)
        values ($1,$2,$3,$4,-1,9,$5,-$5::numeric)`,
        [org, id, item, warehouse, item === oldItem ? 10 : 30],
      );
    }
    await client.query(
      `insert into stk_accruals (org_id,source,source_id,fin_product_id,item_id,warehouse_id,
      qty,qty_consumption,status,realized_entry_id,realized_qty) values ($1,'booking',$2,$3,$4,$5,1,1,$6,$7,$8)`,
      [
        org,
        book,
        product,
        item,
        warehouse,
        completed ? 'realized' : 'open',
        completed ? id : null,
        completed ? 1 : null,
      ],
    );
  };
  await seed(entry, booking, old, oldItem, options.fromStatus ?? 'completed');
  const replacementIssue = randomUUID();
  if (options.replacement)
    await seed(replacementIssue, replacement, target, targetItem, options.replacement);
  if (options.link) {
    const linked =
      options.link === 'unlinked' ? null : options.link === 'original' ? booking : replacement;
    await client.query(
      `insert into pos_tickets (id,org_id,shift_id,human_id,party_id,status,subtotal,discount,total,submitted_at,invoice_provider_ref)
      values ($1,$2,$3,'POS-FIXTURE',$4,'submitted',900,50,850,$5,'synthetic-fiscal-ref')`,
      [sale, org, shift, party, start],
    );
    await client.query(
      `insert into pos_ticket_lines (id,org_id,ticket_id,booking_id,kind,fin_product_id,description,qty,unit_price,discount,total)
      values ($1,$2,$3,$4,'service',$5,'Frozen description',1,900,50,850)`,
      [line, org, sale, linked, options.link === 'original' ? old : target],
    );
    await client.query(
      `insert into pos_payments (org_id,ticket_id,method,amount,shift_id) values ($1,$2,'card',850,$3)`,
      [org, sale, shift],
    );
    await client.query(
      `insert into pos_emissions (org_id,ticket_id,doc_type,serie,correlativo,status) values ($1,$2,'03','B001',1,'accepted')`,
      [org, sale],
    );
  }
  return { ...ids, replacementIssue };
}

async function immutableMoney() {
  return one(`select (select jsonb_agg(p) from pos_payments p) as payments,
    (select jsonb_agg(e) from pos_emissions e) as fiscal,
    (select jsonb_agg(t) from pos_tickets t) as tickets,
    (select jsonb_agg(jsonb_build_array(id, qty::text,unit_price::text,discount::text,total::text)) from pos_ticket_lines) as amounts`);
}

async function apply(id: string, selection: unknown, operationKey = randomUUID()) {
  const preview = await previewBookingServiceCorrection(ctx, id, selection);
  const command = {
    selection,
    operationKey,
    previewHash: preview.previewHash,
    reason: 'Wrong booked service',
  };
  return { answer: await applyBookingServiceCorrection(ctx, id, command, actor), command };
}

describe('checkout service change transaction participant', () => {
  const submitParticipant = (w: Awaited<ReturnType<typeof world>>, fail?: boolean) =>
    withOrgCore(ctx, async (tx) => {
      await applyCheckoutBookingServiceChangesInTx(
        tx,
        ctx,
        await lockStockWrite(tx, ctx),
        [
          {
            kind: 'service',
            bookingId: w.booking,
            finProductId: w.target,
            qty: 1,
            unitPrice: 900,
            bookingServiceChange: { fromProductId: w.old },
            description: 'Target service',
            discount: 50,
          },
        ],
        { partyId: w.party, crmContactId: null },
        actor,
      );
      if (fail) throw new Error('downstream sale failed');
    });

  it('swaps a pending booking and its reservation, rolling both back when the sale aborts', async () => {
    const w = await world({ fromStatus: 'accepted' });
    await expect(submitParticipant(w, true)).rejects.toThrow('downstream sale failed');
    expect(await one('select product_id from sched_bookings')).toEqual({ product_id: w.old });
    expect(await one('select item_id from stk_accruals')).toEqual({ item_id: w.oldItem });
    await submitParticipant(w);
    expect(await one('select product_id from sched_bookings')).toEqual({ product_id: w.target });
    expect(await one('select item_id,status from stk_accruals')).toEqual({
      item_id: w.targetItem,
      status: 'open',
    });
    expect(await one('select count(*)::int as n from stk_ledger')).toEqual({ n: 0 });
  });

  it('refuses direct checkout input with a different price before changing the booking', async () => {
    const w = await world({ fromStatus: 'accepted', targetUnit: '950' });
    await expect(submitParticipant(w)).rejects.toMatchObject({ code: 'price_change_not_allowed' });
    expect(await one('select product_id from sched_bookings')).toEqual({ product_id: w.old });
    expect(await one('select item_id from stk_accruals')).toEqual({ item_id: w.oldItem });
    authority.create = false;
    await expect(submitParticipant(w)).rejects.toMatchObject({
      code: 'booking_service_not_allowed',
    });
    authority.create = true;
    authority.edit = false;
    await expect(submitParticipant(w)).rejects.toMatchObject({
      code: 'booking_service_not_allowed',
    });
  });
});

describe('booking service correction transaction', () => {
  it('keeps the accrual conflict arbiter and archives a released shared ingredient exactly once', async () => {
    const w = await world();
    await client.query(
      'update stk_consumption set item_id=$1,qty_per_unit=2 where fin_product_id=$2',
      [w.oldItem, w.target],
    );
    const previous = await one<{ id: string }>('select id from stk_accruals');
    const { answer } = await apply(w.booking, { mode: 'in_place', toProductId: w.target });
    const archived = await one(`select "before"->'archivedAccruals'->0->>'id' as id,
      "before"->'archivedAccruals'->0->>'status' as status,
      "before"->'archivedAccruals'->0->>'realizedEntryId' as entry from stk_corrections`);
    expect(archived).toEqual({ id: previous?.id, status: 'released', entry: w.entry });
    expect(
      await one('select item_id,realized_qty::text,realized_entry_id from stk_accruals'),
    ).toEqual({
      item_id: w.oldItem,
      realized_qty: '2',
      realized_entry_id: answer.receipt.issuedEntryId,
    });
    expect(await one('select qty::text from stk_bins where item_id=$1', [w.oldItem])).toEqual({
      qty: '8',
    });
  });

  it('keeps the same booking, links the already sold target, and replaces only its proven issue', async () => {
    const w = await world({ link: 'unlinked', targetUnit: '1200' });
    const before = await immutableMoney();
    const { answer, command } = await apply(w.booking, {
      mode: 'in_place',
      toProductId: w.target,
      ticketLineId: w.line,
    });
    expect(answer).toMatchObject({
      replayed: false,
      receipt: {
        originalBookingId: w.booking,
        survivingBookingId: w.booking,
        reversedEntryId: w.entry,
        saleLine: { action: 'link' },
      },
    });
    expect(await immutableMoney()).toEqual(before);
    expect(
      await one('select product_id,event_type_id,title from sched_bookings where id=$1', [
        w.booking,
      ]),
    ).toEqual({ product_id: w.target, event_type_id: w.targetEt, title: 'Target title' });
    expect(await one('select booking_id from pos_ticket_lines where id=$1', [w.line])).toEqual({
      booking_id: w.booking,
    });
    expect(await one('select status from stk_entries where id=$1', [w.entry])).toEqual({
      status: 'cancelled',
    });
    expect(await one('select qty::text from stk_bins where item_id=$1', [w.oldItem])).toEqual({
      qty: '10',
    });
    expect(await one('select qty::text from stk_bins where item_id=$1', [w.targetItem])).toEqual({
      qty: '9',
    });
    expect(await one("select realized_entry_id from stk_accruals where status='realized'")).toEqual(
      { realized_entry_id: answer.receipt.issuedEntryId },
    );
    expect(await applyBookingServiceCorrection(ctx, w.booking, command, actor)).toEqual({
      replayed: true,
      receipt: answer.receipt,
    });
    await expect(
      applyBookingServiceCorrection(ctx, w.booking, { ...command, reason: 'Other' }, actor),
    ).rejects.toMatchObject({ code: 'key_reuse' });
  });

  it.each(['accepted', 'completed'] as const)(
    'adopts an existing %s visit member without issuing twice',
    async (replacement) => {
      const w = await world({ link: 'replacement', replacement });
      const before = await immutableMoney();
      const { answer } = await apply(w.booking, {
        mode: 'adopt',
        replacementBookingId: w.replacement,
      });
      expect(answer.receipt).toMatchObject({
        originalBookingId: w.booking,
        survivingBookingId: w.replacement,
        saleLine: { action: 'keep' },
        reversedEntryId: w.entry,
        retainedEntryId: replacement === 'completed' ? w.replacementIssue : null,
      });
      expect(await immutableMoney()).toEqual(before);
      expect(
        await one('select array_agg(status order by status) as statuses from sched_bookings'),
      ).toEqual({ statuses: ['completed', 'retired_service'] });
      expect(
        await one("select count(*)::int as n from stk_entries where status='submitted'"),
      ).toEqual({ n: 1 });
      expect(
        await one("select count(*)::int as n from stk_accruals where status='realized'"),
      ).toEqual({ n: 1 });
    },
  );

  it('substitutes an already-linked service only on the frozen same-price basis', async () => {
    const w = await world({ link: 'original' });
    const before = await immutableMoney();
    const { answer } = await apply(w.booking, { mode: 'in_place', toProductId: w.target });
    expect(answer.receipt.saleLine?.action).toBe('substitute');
    expect(await immutableMoney()).toEqual(before);
    expect(await one('select fin_product_id,description from pos_ticket_lines')).toEqual({
      fin_product_id: w.target,
      description: 'Target service',
    });
  });

  it('blocks a different price and preserves every money and stock row', async () => {
    const w = await world({ link: 'original', targetUnit: '850' });
    const before = await immutableMoney();
    await expect(
      previewBookingServiceCorrection(ctx, w.booking, { mode: 'in_place', toProductId: w.target }),
    ).rejects.toMatchObject({ code: 'price_change_not_allowed', detail: { ticketId: w.sale } });
    expect(await immutableMoney()).toEqual(before);
    expect(await one('select status from stk_entries')).toEqual({ status: 'submitted' });
    expect(await one('select count(*)::int as n from stk_corrections')).toEqual({ n: 0 });
  });

  it('hints only on the unlinked sale topology, never an intentional name mismatch', async () => {
    const w = await world({ link: 'unlinked' });
    const [booking] = await db.select().from(schedBookings).where(eq(schedBookings.id, w.booking));
    expect(booking).toBeDefined();
    await expect(getBookingServiceCorrectionHint(ctx, booking!)).resolves.toMatchObject({
      bookingId: w.booking,
      lineId: w.line,
      productId: w.target,
      ticketId: w.sale,
    });
    await client.query('update pos_ticket_lines set booking_id=$1 where id=$2', [
      w.booking,
      w.line,
    ]);
    await expect(getBookingServiceCorrectionHint(ctx, booking!)).resolves.toBeNull();
  });

  /** A third service the open visit can switch to; the unlinked fixture line names `target`. */
  async function thirdService(unitPrice: string) {
    const ids = { product: randomUUID(), eventType: randomUUID() };
    await client.query(
      `insert into fin_products (id,org_id,code,name,unit_price) values ($1,$2,'THIRD','Third service',$3)`,
      [ids.product, org, unitPrice],
    );
    await client.query(
      `insert into sched_event_types (id,org_id,title,product_id) values ($1,$2,'Third title',$3)`,
      [ids.eventType, org, ids.product],
    );
    return ids;
  }

  it('refuses a price-changing switch while the paid line is still unlinked', async () => {
    const w = await world({ fromStatus: 'accepted', link: 'unlinked' });
    const third = await thirdService('1500');
    const before = await immutableMoney();
    await expect(
      previewBookingServiceCorrection(ctx, w.booking, {
        mode: 'in_place',
        toProductId: third.product,
      }),
    ).rejects.toMatchObject({ code: 'price_change_not_allowed', detail: { ticketId: w.sale } });
    // The plain editor cannot switch it around the correction either.
    await expect(
      updateBooking(ctx, w.booking, { eventTypeId: third.eventType }),
    ).rejects.toMatchObject({ code: 'use_service_correction' });
    expect(await immutableMoney()).toEqual(before);
    expect(await one('select product_id from sched_bookings where id=$1', [w.booking])).toEqual({
      product_id: w.old,
    });
    expect(await one('select booking_id from pos_ticket_lines where id=$1', [w.line])).toEqual({
      booking_id: null,
    });
  });

  it('links an unlinked charge of another service on a same-price switch', async () => {
    const w = await world({ fromStatus: 'accepted', link: 'unlinked' });
    const third = await thirdService('900');
    const selection = { mode: 'in_place', toProductId: third.product };
    await expect(previewBookingServiceCorrection(ctx, w.booking, selection)).rejects.toMatchObject({
      code: 'line_not_linkable',
      detail: { cause: 'select_sold_service', lineId: w.line },
    });
    const before = await immutableMoney();
    const { answer } = await apply(w.booking, { ...selection, ticketLineId: w.line });
    expect(answer.receipt.saleLine).toMatchObject({
      action: 'link_and_substitute',
      lineId: w.line,
    });
    expect(await immutableMoney()).toEqual(before);
    expect(
      await one('select booking_id,fin_product_id from pos_ticket_lines where id=$1', [w.line]),
    ).toEqual({ booking_id: w.booking, fin_product_id: third.product });
  });

  it('hints before completion when the unlinked charge names another service', async () => {
    const w = await world({ fromStatus: 'accepted', link: 'unlinked' });
    const read = async () =>
      getBookingServiceCorrectionHint(
        ctx,
        (await db.select().from(schedBookings).where(eq(schedBookings.id, w.booking)))[0]!,
      );
    await expect(read()).resolves.toMatchObject({
      bookingId: w.booking,
      lineId: w.line,
      productId: w.target,
      ticketId: w.sale,
    });
    // The charge already names the booked service: nothing to flag.
    await client.query('update pos_ticket_lines set fin_product_id=$1 where id=$2', [
      w.old,
      w.line,
    ]);
    await expect(read()).resolves.toBeNull();
    await client.query("update sched_bookings set status='cancelled' where id=$1", [w.booking]);
    await client.query('update pos_ticket_lines set fin_product_id=$1 where id=$2', [
      w.target,
      w.line,
    ]);
    await expect(read()).resolves.toBeNull();
  });

  it('fails closed on cross-org, outside-window and no-edit requests', async () => {
    const w = await world({ hoursAgo: 25 });
    const selection = { mode: 'in_place', toProductId: w.target };
    await expect(
      previewBookingServiceCorrection({ ...ctx, tenantId: 'other' }, w.booking, selection),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(previewBookingServiceCorrection(ctx, w.booking, selection)).rejects.toMatchObject({
      code: 'needs_manager',
    });
    await client.query(
      'insert into pos_settings(org_id,service_correction_window_hours) values($1,168)',
      [org],
    );
    await expect(previewBookingServiceCorrection(ctx, w.booking, selection)).resolves.toMatchObject(
      { window: { hours: 168, within: true } },
    );
    authority.edit = false;
    await expect(previewBookingServiceCorrection(ctx, w.booking, selection)).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('keeps an in-place open booking unpaid and reserves the new recipe without ledger writes', async () => {
    const w = await world({ fromStatus: 'accepted' });
    const { answer } = await apply(w.booking, { mode: 'in_place', toProductId: w.target });
    expect(answer.receipt).toMatchObject({
      originalBookingId: w.booking,
      saleLine: null,
      issuedEntryId: null,
    });
    expect(await one('select status,item_id from stk_accruals')).toEqual({
      status: 'open',
      item_id: w.targetItem,
    });
    expect(await one('select count(*)::int as n from stk_ledger')).toEqual({ n: 0 });
  });

  it('refuses counted stock even when the checkpoint opt-in is off', async () => {
    const w = await world();
    const count = randomUUID();
    await client.query(
      "insert into stk_counts (id,org_id,warehouse_id,counted_at,status) values ($1,$2,$3,now(),'locked')",
      [count, org, w.warehouse],
    );
    await client.query(
      'insert into stk_count_lines (org_id,count_id,item_id,warehouse_id) values ($1,$2,$3,$4)',
      [org, count, w.targetItem, w.warehouse],
    );
    await expect(
      previewBookingServiceCorrection(ctx, w.booking, { mode: 'in_place', toProductId: w.target }),
    ).rejects.toMatchObject({ code: 'manual_review', detail: { cause: 'counted_stock' } });
    expect(
      await one("select count(*)::int as n from stk_entries where status='submitted'"),
    ).toEqual({ n: 1 });
  });

  it('leaves a plausible detached issue and the original issue untouched', async () => {
    const w = await world();
    const detached = randomUUID();
    await client.query(
      `insert into stk_entries (id,org_id,type,status,party_id,posted_at)
        values ($1,$2,'issue','submitted',$3,now() - interval '1 minute')`,
      [detached, org, w.party],
    );
    await client.query(
      `insert into stk_ledger (org_id,entry_id,item_id,warehouse_id,qty_delta,qty_after,valuation_rate,value_delta)
        values ($1,$2,$3,$4,-1,9,30,-30)`,
      [org, detached, w.targetItem, w.warehouse],
    );
    await expect(
      previewBookingServiceCorrection(ctx, w.booking, { mode: 'in_place', toProductId: w.target }),
    ).rejects.toMatchObject({
      code: 'manual_review',
      detail: { cause: 'potential_detached_issue' },
    });
    expect(
      await one("select count(*)::int as n from stk_entries where status='submitted'"),
    ).toEqual({ n: 2 });
    expect(await one('select count(*)::int as n from stk_corrections')).toEqual({ n: 0 });
  });

  it('refuses a locked accounting period even with manager authority', async () => {
    const w = await world();
    const selection = { mode: 'in_place', toProductId: w.target };
    const preview = await previewBookingServiceCorrection(ctx, w.booking, selection);
    await client.query(
      "insert into pos_period_locks(org_id,period) values($1,to_char(now() at time zone 'America/Lima','YYYY-MM'))",
      [org],
    );
    authority.manage = true;
    await expect(
      applyBookingServiceCorrection(
        ctx,
        w.booking,
        {
          selection,
          reason: 'Accounting period fixture',
          previewHash: preview.previewHash,
          operationKey: randomUUID(),
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: 'period_locked' });
    expect(await one('select status from stk_entries')).toEqual({ status: 'submitted' });
    expect(await one('select count(*)::int as n from stk_corrections')).toEqual({ n: 0 });
  });

  it('moves the existing sale link to the replacement without changing the frozen line amounts', async () => {
    const w = await world({ link: 'original', replacement: 'accepted' });
    const before = await immutableMoney();
    const { answer } = await apply(w.booking, {
      mode: 'adopt',
      replacementBookingId: w.replacement,
    });
    expect(answer.receipt.saleLine).toMatchObject({
      action: 'move_and_substitute',
      lineId: w.line,
    });
    expect(
      await one('select booking_id,fin_product_id from pos_ticket_lines where id=$1', [w.line]),
    ).toEqual({ booking_id: w.replacement, fin_product_id: w.target });
    expect(await immutableMoney()).toEqual(before);
  });

  it('requires an explicit unlinked sale line before adopting a replacement', async () => {
    const w = await world({ link: 'unlinked', replacement: 'accepted', targetUnit: '1200' });
    const selection = { mode: 'adopt', replacementBookingId: w.replacement };
    await expect(previewBookingServiceCorrection(ctx, w.booking, selection)).rejects.toMatchObject({
      code: 'line_not_linkable',
      detail: { cause: 'select_sold_service', lineId: w.line, ticketLabel: 'POS-FIXTURE' },
    });
    const before = await immutableMoney();
    const { answer } = await apply(w.booking, { ...selection, ticketLineId: w.line });
    expect(answer.receipt.saleLine).toMatchObject({ action: 'link', lineId: w.line });
    expect(await one('select booking_id from pos_ticket_lines where id=$1', [w.line])).toEqual({
      booking_id: w.replacement,
    });
    expect(await immutableMoney()).toEqual(before);
  });

  it('refuses an adoption across clients or with another live service charge', async () => {
    const w = await world({ link: 'replacement', replacement: 'accepted' });
    const selection = { mode: 'adopt', replacementBookingId: w.replacement };
    await client.query('update sched_bookings set party_id=$2 where id=$1', [
      w.replacement,
      randomUUID(),
    ]);
    await expect(previewBookingServiceCorrection(ctx, w.booking, selection)).rejects.toMatchObject({
      code: 'replacement_not_eligible',
    });
    await client.query('update sched_bookings set party_id=$2 where id=$1', [
      w.replacement,
      w.party,
    ]);
    await client.query(
      `insert into pos_ticket_lines (org_id,ticket_id,booking_id,kind,fin_product_id)
      values ($1,$2,$3,'service',$4)`,
      [org, w.sale, w.booking, w.old],
    );
    await expect(previewBookingServiceCorrection(ctx, w.booking, selection)).rejects.toMatchObject({
      code: 'line_not_linkable',
    });
  });

  it('serializes a same-booking correction and adoption from two competing previews', async () => {
    const w = await world({ replacement: 'accepted' });
    const adoption = { mode: 'adopt', replacementBookingId: w.replacement };
    const inPlace = { mode: 'in_place', toProductId: w.target };
    const commands = await Promise.all(
      [adoption, inPlace].map(async (selection) => ({
        selection,
        operationKey: randomUUID(),
        reason: 'Racing correction',
        previewHash: (await previewBookingServiceCorrection(ctx, w.booking, selection)).previewHash,
      })),
    );
    const results = await Promise.allSettled(
      commands.map((command) => applyBookingServiceCorrection(ctx, w.booking, command, actor)),
    );
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'already_corrected' },
    });
    expect(await one('select count(*)::int as n from stk_corrections')).toEqual({ n: 1 });
  });

  it('rolls back reversal, reissue, sale link, status and audit on a late receipt failure', async () => {
    const w = await world({ link: 'replacement', replacement: 'accepted' });
    await client.exec(`create function fixture_fail_receipt() returns trigger language plpgsql as
      'begin raise exception ''late receipt failure''; end';
      create trigger fixture_fail_receipt before insert on stk_corrections for each row
      execute function fixture_fail_receipt();`);
    try {
      await expect(
        apply(w.booking, { mode: 'adopt', replacementBookingId: w.replacement }),
      ).rejects.toHaveProperty('cause.message', 'late receipt failure');
      expect(await one('select status from sched_bookings where id=$1', [w.booking])).toEqual({
        status: 'completed',
      });
      expect(await one('select status from sched_bookings where id=$1', [w.replacement])).toEqual({
        status: 'accepted',
      });
      expect(await one('select status from stk_entries where id=$1', [w.entry])).toEqual({
        status: 'submitted',
      });
      expect(await one('select count(*)::int as n from stk_ledger')).toEqual({ n: 1 });
      expect(await one('select count(*)::int as n from doc_audit_log')).toEqual({ n: 0 });
    } finally {
      await client.exec(
        'drop trigger fixture_fail_receipt on stk_corrections; drop function fixture_fail_receipt()',
      );
    }
  });
});
