/**
 * The till's client account read (GET /api/pos/accounts/[clientKey]) on real
 * postgres.js through the Hub's own Drizzle wrapper. The PGlite suite next to
 * this file serializes Dates itself, so it never saw the production failure:
 * drizzle-orm/postgres-js swaps postgres.js's timestamptz serializer for
 * identity, and the raw `Date` window params of `unchargedAppointmentsInTx`
 * reached the socket as objects (ERR_INVALID_ARG_TYPE, December 2026).
 * Temp tables inside a rolled-back transaction: nothing is left behind.
 */
import { sql } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { afterAll, describe, expect, it } from 'vitest';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { finProductComponents, finProducts } from '$server/db/pg-finance-schema';
import { posPayments, posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { crmContacts } from '$server/db/pg-crm-schema';
import { getCoreDb } from '$server/db/pg-client';
import { resetAllPgPools } from '$server/db/pg-pool';
import type { CoreTx } from '$server/db/with-org-core';
import { DEFAULT_DEPOSIT_RULE } from '../crm-deposit-rule';
import { unchargedAppointmentsInTx } from './sale-appointments';
import { findUnusedReservationInTx } from './unused-reservation';

const dbUrl = testDatabaseUrl();
// The Hub pool reads its URL lazily from this env var (stubbed $env/dynamic/private).
if (dbUrl) process.env.SUPABASE_DB_URL = dbUrl;

const ORG = 'org-pos-account-dates';
const PARTY = '10000000-0000-4000-8000-000000000001';
const BOOKING = '40000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-11-17T00:28:30Z');
const ROLLBACK = new Error('rollback');

describe.skipIf(!dbUrl)('POS client account appointments on postgres.js', () => {
  afterAll(() => resetAllPgPools());

  it('lists the client appointment within the date window instead of failing on Date params', async () => {
    let out: Awaited<ReturnType<typeof unchargedAppointmentsInTx>> | undefined;
    await getCoreDb()
      .transaction(async (tx) => {
        for (const table of [schedBookings, posTickets, posTicketLines, crmContacts]) {
          const c = getTableConfig(table);
          const columns = c.columns.map((col) => `"${col.name}" ${col.getSQLType()}`).join(',');
          await tx.execute(sql.raw(`create temp table "${c.name}" (${columns}) on commit drop`));
        }
        await tx.execute(sql`
          insert into sched_bookings (id, org_id, uid, start_time, end_time, status, party_id, metadata)
          values (${BOOKING}, ${ORG}, 'uid-1', '2026-11-18T22:15:00Z', '2026-11-18T23:15:00Z',
                  'accepted', ${PARTY}, '{}')`);
        out = await unchargedAppointmentsInTx(
          tx as unknown as CoreTx,
          ORG,
          { partyId: PARTY, crmContactId: null },
          NOW,
        );
        throw ROLLBACK;
      })
      .catch((error: unknown) => {
        if (error !== ROLLBACK) throw error;
      });
    expect(out).toEqual([
      {
        bookingId: BOOKING,
        productId: null,
        startTime: '2026-11-18T22:15:00.000Z',
        status: 'accepted',
      },
    ]);
  });

  it('names a paid reservation only while it is unused, for the same client, service and organization', async () => {
    const id = (n: number) => `90000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const OTHER_PARTY = id(1);
    const CONTACT = id(2);
    const RESERVATION = id(10);
    const TREATMENT = id(11);
    const PACKAGE = id(12);
    const results: Record<string, unknown> = {};
    await getCoreDb()
      .transaction(async (raw) => {
        const tx = raw as unknown as CoreTx;
        for (const table of [
          schedBookings,
          posTickets,
          posTicketLines,
          posPayments,
          crmContacts,
          finProducts,
          finProductComponents,
        ]) {
          const c = getTableConfig(table);
          const columns = c.columns.map((col) => `"${col.name}" ${col.getSQLType()}`).join(',');
          await tx.execute(sql.raw(`create temp table "${c.name}" (${columns}) on commit drop`));
        }
        await tx.execute(sql`insert into fin_products (id, org_id, name, kind) values
          (${RESERVATION}, ${ORG}, 'Reserva de consulta', 'service'),
          (${TREATMENT}, ${ORG}, 'Treatment', 'service'),
          (${PACKAGE}, ${ORG}, 'Reserva x3', 'service')`);
        await tx.execute(sql`insert into fin_product_components (id, org_id, bundle_product_id, child_product_id)
          values (${id(13)}, ${ORG}, ${PACKAGE}, ${TREATMENT})`);
        await tx.execute(
          sql`insert into crm_contacts (id, org_id, party_id) values (${CONTACT}, ${ORG}, ${PARTY})`,
        );

        const ask = async (over: Record<string, unknown> = {}, rule = DEFAULT_DEPOSIT_RULE) => {
          const { orgId, ...query } = {
            orgId: ORG,
            partyId: PARTY,
            productIds: [RESERVATION, TREATMENT, PACKAGE],
            ...over,
          };
          return findUnusedReservationInTx(tx, orgId as string, query as never, rule);
        };
        /** One earlier sale; `check` runs against it alone. */
        const sale = async (
          name: string,
          over: {
            product?: string;
            party?: string | null;
            contact?: string | null;
            status?: string;
            paid?: number;
            booking?: string | null;
            daysAgo?: number;
            plan?: string | null;
            redemption?: string | null;
          } = {},
          check: () => Promise<unknown> = () => ask(),
        ) => {
          const o = {
            product: RESERVATION,
            party: PARTY as string | null,
            contact: null as string | null,
            status: 'submitted',
            paid: 100,
            booking: 'accepted' as string | null,
            daysAgo: 6,
            plan: null as string | null,
            redemption: null as string | null,
            ...over,
          };
          await tx.execute(sql`insert into pos_tickets
            (id, org_id, party_id, crm_contact_id, status, total, currency, submitted_at) values
            (${id(20)}, ${ORG}, ${o.party}, ${o.contact}, ${o.status}, ${o.paid}, 'PEN',
             now() - make_interval(days => ${o.daysAgo}))`);
          if (o.booking)
            await tx.execute(sql`insert into sched_bookings (id, org_id, start_time, status)
              values (${BOOKING}, ${ORG}, '2026-12-28T16:00:00Z', ${o.booking})`);
          await tx.execute(sql`insert into pos_ticket_lines
            (id, org_id, ticket_id, kind, fin_product_id, booking_id, total, plan_id, redemption_id) values
            (${id(21)}, ${ORG}, ${id(20)}, 'service', ${o.product}, ${o.booking ? BOOKING : null},
             ${o.paid}, ${o.plan}, ${o.redemption})`);
          await tx.execute(sql`insert into pos_payments (id, org_id, ticket_id, amount)
            values (${id(22)}, ${ORG}, ${id(20)}, ${o.paid})`);
          const hit = (await check()) as { amount: number; visitAt: string | null } | null;
          results[name] = hit && [hit.amount, hit.visitAt];
          for (const t of ['pos_tickets', 'pos_ticket_lines', 'pos_payments', 'sched_bookings'])
            await tx.execute(sql.raw(`delete from pg_temp.${t}`));
        };

        await sale('unused');
        await sale('no appointment yet', { booking: null });
        await sale('no appointment, old', { booking: null, daysAgo: 45 });
        await sale('sold to the contact', { party: null, contact: CONTACT });
        for (const status of ['completed', 'cancelled', 'no_show'])
          await sale(status, { booking: status });
        await sale('void sale', { status: 'void' });
        await sale('nothing paid', { paid: 0 });
        await sale('other client', { party: OTHER_PARTY });
        await sale('treatment', { product: TREATMENT });
        await sale('package', { product: PACKAGE });
        await sale('instalment', { plan: id(30) });
        await sale('package session', { redemption: id(31) });
        await sale('other service on the cart', {}, () => ask({ productIds: [TREATMENT] }));
        await sale('other organization', {}, () => ask({ orgId: 'org-other' }));
        await sale('the same charge resent', {}, () => ask({ exceptTicketId: id(20) }));
        await sale('organization without the rule', {}, () => ask({}, { keywords: [], label: '' }));
        await sale('organization with its own word', { product: TREATMENT }, () =>
          ask({}, { keywords: ['treat'], label: '' }),
        );
        throw ROLLBACK;
      })
      .catch((error: unknown) => {
        if (error !== ROLLBACK) throw error;
      });
    const visit = [100, '2026-12-28T16:00:00.000Z'];
    expect(results).toEqual({
      unused: visit,
      'no appointment yet': [100, null],
      'no appointment, old': null,
      'sold to the contact': visit,
      completed: null,
      cancelled: null,
      no_show: null,
      'void sale': null,
      'nothing paid': null,
      'other client': null,
      treatment: null,
      package: null,
      instalment: null,
      'package session': null,
      'other service on the cart': null,
      'other organization': null,
      'the same charge resent': null,
      'organization without the rule': null,
      'organization with its own word': visit,
    });
  });
});
