import '$server/test-utils/stock-work-unit-boundary';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { finProducts } from '$server/db/pg-finance-schema';
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { schedBookingProducts, schedBookings } from '$server/db/pg-scheduling-schema';

/** Planned products on real SQL (PGlite) while the services of a visit change order. */

vi.mock('$server/db/with-org-core', async (original) => ({
  ...(await original<typeof import('$server/db/with-org-core')>()),
  withOrgCore: (ctx: CoreCtx, fn: Parameters<CoreCtx['db']['transaction']>[0]) =>
    ctx.db.transaction(fn),
}));
import {
  addProductToVisit,
  DuplicateVisitProductError,
  removeProductFromVisit,
  reorderVisit,
  setVisitProductQty,
  visitMembers,
  visitProductsForAnchor,
} from './scheduling-bookings.service';

const client = new PGlite();
const ORG = 'org-visit';
const ctx = { db: drizzle(client), tenantId: ORG } as unknown as CoreCtx;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C, CREAM, SERUM, STAFF, GROUP] = [1, 2, 3, 10, 11, 20, 30].map(id);
const tables = [schedBookings, schedBookingProducts, finProducts, posTickets, posTicketLines];

beforeAll(async () => {
  for (const table of tables) {
    const { name, columns } = getTableConfig(table);
    await client.exec(
      `create table "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(',')})`,
    );
  }
  await client.exec(`
    alter table sched_booking_products alter column id set default gen_random_uuid();
    create unique index one_line on sched_booking_products (booking_id, product_id);
  `);
}, 30_000);
afterAll(() => client.close());
beforeEach(async () => {
  await client.exec(`
    truncate ${tables.map((t) => getTableConfig(t).name).join(',')};
    insert into fin_products (id, org_id, name, active, unit_price) values
      ('${CREAM}', '${ORG}', 'Cream', true, 50), ('${SERUM}', '${ORG}', 'Serum', true, 60);
    insert into sched_bookings (id, org_id, resource_id, status, start_time, end_time, metadata)
      select v.id::uuid, '${ORG}', '${STAFF}', 'accepted', '2030-01-07T15:00Z', '2030-01-07T16:00Z',
        jsonb_build_object('groupId', '${GROUP}', 'groupSeq', v.seq)
      from (values ('${A}', 0), ('${B}', 1), ('${C}', 2)) v(id, seq);
  `);
});

/** The list the drawer shows, whichever service was opened. */
async function shown() {
  const ids = (await visitMembers(ctx, B)).members.map((m) => m.id);
  return (await visitProductsForAnchor(ctx, ids[0], ids)).map((p) => [p.name, p.qty, p.paid]);
}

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
    await client.exec(`
      insert into pos_tickets (id, org_id, status) values ('${id(40)}', '${ORG}', 'submitted');
      insert into pos_ticket_lines (org_id, ticket_id, booking_id, fin_product_id)
        values ('${ORG}', '${id(40)}', '${A}', '${CREAM}');
    `);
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
