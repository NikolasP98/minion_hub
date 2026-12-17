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
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { crmContacts } from '$server/db/pg-crm-schema';
import { getCoreDb } from '$server/db/pg-client';
import { resetAllPgPools } from '$server/db/pg-pool';
import type { CoreTx } from '$server/db/with-org-core';
import { unchargedAppointmentsInTx } from './sale-appointments';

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
});
