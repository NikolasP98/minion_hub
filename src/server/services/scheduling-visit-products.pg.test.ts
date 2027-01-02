import '$server/test-utils/stock-work-unit-boundary';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { docAuditLog } from '$server/db/pg-activity-schema';
import * as crm from '$server/db/pg-crm-schema';
import { finProducts } from '$server/db/pg-finance-schema';
import * as pos from '$server/db/pg-pos-schema';
import * as reminders from '$server/db/pg-reminders-schema';
import * as sales from '$server/db/pg-sales-schema';
import * as scheduling from '$server/db/pg-scheduling-schema';
import * as stock from '$server/db/pg-schema/stock';

/** Planned products on real SQL (PGlite) while the services of a visit change order. */

vi.mock('$server/db/with-org-core', async (original) => ({
  ...(await original<typeof import('$server/db/with-org-core')>()),
  withOrgCore: (ctx: CoreCtx, fn: Parameters<CoreCtx['db']['transaction']>[0]) =>
    ctx.db.transaction(fn),
}));
import {
  addProductToVisit,
  deleteBooking,
  DuplicateVisitProductError,
  removeProductFromVisit,
  removeServiceFromVisit,
  reorderVisit,
  setVisitProductQty,
  ungroupBooking,
  visitMembers,
  visitProductsForAnchor,
} from './scheduling-bookings.service';

const client = new PGlite();
const ORG = 'org-visit';
const ctx = { db: drizzle(client), tenantId: ORG } as unknown as CoreCtx;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C, CREAM, SERUM, STAFF, GROUP] = [1, 2, 3, 10, 11, 20, 30].map(id);
const tables: PgTable[] = [
  docAuditLog,
  finProducts,
  ...[scheduling, pos, stock, sales, crm, reminders].flatMap((schema) =>
    Object.values(schema).filter((t): t is PgTable => is(t, PgTable)),
  ),
];

beforeAll(async () => {
  for (const table of tables) {
    const { name, columns } = getTableConfig(table);
    await client.exec(
      `create table if not exists "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(',')})`,
    );
  }
  await client.exec(`
    alter table sched_booking_products alter column id set default gen_random_uuid();
    alter table sched_bookings add primary key (id);
    alter table sched_booking_products
      add foreign key (booking_id) references sched_bookings (id) on delete cascade;
    create unique index one_line on sched_booking_products (booking_id, product_id);
  `);
}, 30_000);
afterAll(() => client.close());
beforeEach(async () => {
  await client.exec(`
    truncate fin_products, pos_tickets, pos_ticket_lines, sched_bookings, sched_booking_products;
    insert into fin_products (id, org_id, name, active, unit_price) values
      ('${CREAM}', '${ORG}', 'Cream', true, 50), ('${SERUM}', '${ORG}', 'Serum', true, 60);
    insert into sched_bookings (id, org_id, resource_id, status, start_time, end_time, metadata)
      select v.id::uuid, '${ORG}', '${STAFF}', 'accepted', '2030-01-07T15:00Z', '2030-01-07T16:00Z',
        jsonb_build_object('groupId', '${GROUP}', 'groupSeq', v.seq, 'groupLength', 20)
      from (values ('${A}', 0), ('${B}', 1), ('${C}', 2)) v(id, seq);
  `);
});

/** The list the drawer shows when `opened` is opened. */
async function shown(opened = B) {
  const members = (await visitMembers(ctx, opened)).members.map((m) => m.id);
  const ids = members.length ? members : [opened];
  return (await visitProductsForAnchor(ctx, ids[0], ids)).map((p) => [p.name, p.qty, p.paid]);
}

/** A sale of the cream whose line names `booking`. */
const charge = (booking: string) =>
  client.exec(`
    insert into pos_tickets (id, org_id, status) values ('${id(40)}', '${ORG}', 'submitted');
    insert into pos_ticket_lines (org_id, ticket_id, booking_id, fin_product_id)
      values ('${ORG}', '${id(40)}', '${booking}', '${CREAM}');
  `);
const cancel = (booking: string) =>
  client.exec(`update sched_bookings set status = 'cancelled' where id = '${booking}'`);
const drop = (booking: string) => client.exec(`delete from sched_bookings where id = '${booking}'`);
const separate = (booking: string) => ungroupBooking(ctx, booking, { overrideConflicts: true });

describe('planned products when a service leaves the visit', () => {
  beforeEach(() => addProductToVisit(ctx, A, CREAM, 2));

  it('stay when the service that was moved to the front is removed', async () => {
    await reorderVisit(ctx, GROUP, [B, A, C]);
    await removeServiceFromVisit(ctx, B);
    expect(await shown(A)).toEqual([['Cream', 2, false]]);
  });

  it('stay when the original first service is removed, down to the last service', async () => {
    await removeServiceFromVisit(ctx, A);
    expect(await shown(C)).toEqual([['Cream', 2, false]]);
    await removeServiceFromVisit(ctx, B);
    expect(await shown(C)).toEqual([['Cream', 2, false]]);
  });

  it('a paid product stays paid when the moved services are separated', async () => {
    await drop(C);
    await charge(A);
    await reorderVisit(ctx, GROUP, [B, A]);
    await separate(B);
    expect(await shown(A)).toEqual([['Cream', 2, true]]);
    expect(await shown(B)).toEqual([]);
  });

  it('the paid first service takes its product out of a visit of three, an unpaid one stays', async () => {
    await addProductToVisit(ctx, A, SERUM);
    await charge(A);
    await separate(A);
    expect(await shown(A)).toEqual([['Cream', 2, true]]);
    expect(await shown(C)).toEqual([['Serum', 1, false]]);
  });

  it('a sale of a service with its own product hides no unpaid product, before or after', async () => {
    // B came with its own cream, already paid; the visit plans another one that is not.
    await client.exec(
      `insert into sched_booking_products (org_id, booking_id, product_id, qty) values ('${ORG}', '${B}', '${CREAM}', 1)`,
    );
    await charge(B);
    expect(await shown(A)).toEqual([['Cream', 2, false]]);
    await separate(B);
    expect(await shown(A)).toEqual([['Cream', 2, false]]);
    expect(await shown(B)).toEqual([['Cream', 1, true]]);
  });

  it.each([
    ['separated', () => separate(C)],
    ['removed', () => removeServiceFromVisit(ctx, C)],
  ])(
    'move to a live service when the first one is cancelled and the last is %s',
    async (_n, act) => {
      await cancel(B);
      await reorderVisit(ctx, GROUP, [B, A, C]);
      await act();
      expect(await shown(A)).toEqual([['Cream', 2, false]]);
    },
  );
});

describe('deleting one booking of a visit from the bookings list', () => {
  beforeEach(() => addProductToVisit(ctx, A, CREAM, 2));
  const visit = async () =>
    (
      await client.query(
        `select id, metadata ->> 'groupSeq' as seq, to_char(end_time at time zone 'UTC', 'HH24:MI') as until
         from sched_bookings order by seq, id`,
      )
    ).rows;

  it('keeps the products, and puts order and times right like a removal', async () => {
    await deleteBooking(ctx, A);
    expect(await shown(C)).toEqual([['Cream', 2, false]]);
    expect(await visit()).toEqual([
      { id: B, seq: '0', until: '15:40' },
      { id: C, seq: '1', until: '15:40' },
    ]);
  });

  it('a cancelled one hands its products over and leaves order and times alone', async () => {
    await cancel(A);
    await deleteBooking(ctx, A);
    expect(await shown(B)).toEqual([['Cream', 2, false]]);
    expect(await visit()).toEqual([
      { id: B, seq: '1', until: '16:00' },
      { id: C, seq: '2', until: '16:00' },
    ]);
  });

  it('the last live one is deleted as before', async () => {
    await drop(C);
    await cancel(B);
    await deleteBooking(ctx, A);
    expect((await visit()).map((r) => (r as { id: string }).id)).toEqual([B]);
  });
});

describe('a first service that a correction retired', () => {
  beforeEach(() =>
    client.exec(`update sched_bookings set status = 'retired_service' where id = '${A}'`),
  );

  it('does not receive the products planned afterwards', async () => {
    await addProductToVisit(ctx, B, CREAM);
    const { rows } = await client.query('select booking_id from sched_booking_products');
    expect(rows).toEqual([{ booking_id: B }]);
  });

  it('does not stop a reorder of the services that are shown', async () => {
    await addProductToVisit(ctx, B, CREAM);
    await reorderVisit(ctx, GROUP, [C, B]);
    const { rows } = await client.query('select booking_id from sched_booking_products');
    expect(rows).toEqual([{ booking_id: C }]);
  });
});

describe('planned products when the services of a visit are reordered', () => {
  it('stay on the list and stay editable from either service', async () => {
    await addProductToVisit(ctx, A, CREAM, 2);
    await reorderVisit(ctx, GROUP, [B, A, C]);
    expect(await shown()).toEqual([['Cream', 2, false]]);
    await expect(addProductToVisit(ctx, A, CREAM)).rejects.toThrow('already on this event');
    await setVisitProductQty(ctx, A, CREAM, 3);
    expect(await shown()).toEqual([['Cream', 3, false]]);
    await removeProductFromVisit(ctx, B, CREAM);
    expect(await shown()).toEqual([]);
  });

  it('a paid product still reads as paid', async () => {
    await addProductToVisit(ctx, A, CREAM);
    await charge(A);
    await reorderVisit(ctx, GROUP, [C, B, A]);
    expect(await shown()).toEqual([['Cream', 1, true]]);
  });

  it('a product planned on both services refuses the reorder and changes nothing', async () => {
    await client.exec(`
      insert into sched_booking_products (org_id, booking_id, product_id, qty) values
        ('${ORG}', '${A}', '${CREAM}', 2), ('${ORG}', '${A}', '${SERUM}', 1),
        ('${ORG}', '${B}', '${CREAM}', 5);
    `);
    const state = async () =>
      (
        await client.query(
          `select booking_id, product_id, qty from sched_booking_products order by 1, 2`,
        )
      ).rows;
    const before = await state();
    await expect(reorderVisit(ctx, GROUP, [B, A, C])).rejects.toBeInstanceOf(
      DuplicateVisitProductError,
    );
    expect(await state()).toEqual(before);
    expect((await visitMembers(ctx, B)).members.map((m) => m.id)).toEqual([A, B, C]);
  });
});
