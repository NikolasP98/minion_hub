import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { crmContacts } from '$server/db/pg-crm-schema';
import type { CoreTx } from '$server/db/with-org-core';
import {
  chargingSaleInTx,
  clearSaleMarksInTx,
  livePartMarkInTx,
  liveSaleMarkInTx,
  markedLineIdsInTx,
  sameClientInTx,
  unchargedAppointmentsInTx,
  writeSaleMarkInTx,
  assertLineBookingsInTx,
} from './sale-appointments';

/** Spec 133: the rules a sale line follows to charge an appointment, on real SQL. */
const client = new PGlite();
const db = drizzle(client);
const tx = db as unknown as CoreTx;
const ORG = 'org-133';
const NOW = new Date('2026-11-18T23:00:00Z');
const PARTY = '10000000-0000-4000-8000-000000000001';
const OTHER_PARTY = '10000000-0000-4000-8000-000000000002';
const CONTACT = '20000000-0000-4000-8000-000000000001';
const SERVICE = '30000000-0000-4000-8000-000000000001';
const uuid = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

beforeAll(async () => {
  for (const table of [schedBookings, posTickets, posTicketLines, crmContacts]) {
    const c = getTableConfig(table);
    await client.exec(
      `CREATE TABLE "${c.name}" (${c.columns.map((col) => `"${col.name}" ${col.getSQLType()}`).join(',')})`,
    );
  }
});
afterAll(() => client.close());
beforeEach(async () => {
  await client.exec('TRUNCATE sched_bookings, pos_tickets, pos_ticket_lines, crm_contacts');
  await client.query('INSERT INTO crm_contacts (id, org_id, party_id) VALUES ($1, $2, $3)', [
    CONTACT,
    ORG,
    PARTY,
  ]);
});

async function booking(
  n: number,
  o: {
    start?: string;
    status?: string;
    partyId?: string | null;
    contact?: string | null;
    meta?: object;
  } = {},
) {
  await client.query(
    `INSERT INTO sched_bookings (id, org_id, uid, start_time, end_time, status, product_id, party_id, crm_contact_id, metadata)
     VALUES ($1, $2, $9, $3, $3, $4, $5, $6, $7, $8)`,
    [
      uuid(n),
      ORG,
      o.start ?? '2026-11-18T22:15:00Z',
      o.status ?? 'accepted',
      SERVICE,
      o.partyId === undefined ? PARTY : o.partyId,
      o.contact ?? null,
      JSON.stringify(o.meta ?? {}),
      `uid-${n}`,
    ],
  );
  return uuid(n);
}
async function sale(n: number, status = 'submitted') {
  await client.query(
    'INSERT INTO pos_tickets (id, org_id, human_id, status, party_id) VALUES ($1, $2, $3, $4, $5)',
    [uuid(100 + n), ORG, `POS-2026-00${100 + n}`, status, PARTY],
  );
  return uuid(100 + n);
}
async function line(n: number, ticketId: string, bookingId: string | null, kind = 'service') {
  await client.query(
    'INSERT INTO pos_ticket_lines (id, org_id, ticket_id, kind, booking_id, fin_product_id) VALUES ($1, $2, $3, $4, $5, $6)',
    [uuid(200 + n), ORG, ticketId, kind, bookingId, SERVICE],
  );
  return uuid(200 + n);
}

describe('unchargedAppointmentsInTx', () => {
  it('offers the client’s live and completed appointments, closest first', async () => {
    const far = await booking(1, { start: '2026-11-25T15:00:00Z' });
    const near = await booking(2, { start: '2026-11-18T22:15:00Z', status: 'completed' });
    const out = await unchargedAppointmentsInTx(
      tx,
      ORG,
      { partyId: PARTY, crmContactId: null },
      NOW,
    );
    expect(out.map((a) => a.bookingId)).toEqual([near, far]);
  });

  it('excludes cancelled, rejected, no-show, other clients, stale and already charged ones', async () => {
    await booking(1, { status: 'cancelled' });
    await booking(2, { status: 'rejected' });
    await booking(3, { status: 'no_show' });
    await booking(4, { partyId: OTHER_PARTY });
    await booking(5, { start: '2026-09-01T15:00:00Z' });
    const charged = await booking(6);
    await line(1, await sale(1), charged);
    const out = await unchargedAppointmentsInTx(
      tx,
      ORG,
      { partyId: PARTY, crmContactId: null },
      NOW,
    );
    expect(out).toEqual([]);
  });

  it('a void sale or a product line does not charge the appointment', async () => {
    const a = await booking(1);
    const b = await booking(2, { start: '2026-11-19T15:00:00Z' });
    await line(1, await sale(1, 'void'), a);
    await line(2, await sale(2), b, 'product');
    const out = await unchargedAppointmentsInTx(
      tx,
      ORG,
      { partyId: PARTY, crmContactId: null },
      NOW,
    );
    expect(out.map((x) => x.bookingId).sort()).toEqual([a, b].sort());
  });

  it('matches a party-less appointment through the party’s CRM contact', async () => {
    const a = await booking(1, { partyId: null, contact: CONTACT });
    const out = await unchargedAppointmentsInTx(
      tx,
      ORG,
      { partyId: PARTY, crmContactId: null },
      NOW,
    );
    expect(out.map((x) => x.bookingId)).toEqual([a]);
  });

  it('a walk-in with no client gets nothing', async () => {
    await booking(1);
    expect(
      await unchargedAppointmentsInTx(tx, ORG, { partyId: null, crmContactId: null }, NOW),
    ).toEqual([]);
  });
});

describe('chargingSaleInTx', () => {
  it('names the live sale that charges the appointment, skipping the claimant', async () => {
    const a = await booking(1);
    const t = await sale(1);
    const l = await line(1, t, a);
    expect(await chargingSaleInTx(tx, ORG, a)).toEqual({ ticketId: t, humanId: 'POS-2026-00101' });
    expect(await chargingSaleInTx(tx, ORG, a, l)).toBeNull();
  });
});

describe('sameClientInTx', () => {
  it('party, contact-of-party, and no-client rules', async () => {
    const sale = { partyId: PARTY, crmContactId: null };
    expect(await sameClientInTx(tx, ORG, { partyId: PARTY, crmContactId: null }, sale)).toBe(true);
    expect(await sameClientInTx(tx, ORG, { partyId: OTHER_PARTY, crmContactId: null }, sale)).toBe(
      false,
    );
    expect(await sameClientInTx(tx, ORG, { partyId: null, crmContactId: CONTACT }, sale)).toBe(
      true,
    );
    expect(
      await sameClientInTx(
        tx,
        ORG,
        { partyId: PARTY, crmContactId: null },
        { partyId: null, crmContactId: null },
      ),
    ).toBe(false);
  });
});

describe('the mark', () => {
  it('is live while its line points at the booking, and merges into metadata', async () => {
    const a = await booking(1, { meta: { groupId: 'g-1' } });
    const t = await sale(1);
    const l = await line(1, t, a);
    const mark = { ticketId: t, humanId: 'POS-2026-00101', lineId: l, at: NOW.toISOString() };
    await writeSaleMarkInTx(tx, ORG, a, { issuedAtSale: mark });
    expect(await liveSaleMarkInTx(tx, ORG, a)).toEqual(mark);
    const meta = (
      await client.query<{ metadata: Record<string, unknown> }>(
        'SELECT metadata FROM sched_bookings WHERE id = $1',
        [a],
      )
    ).rows[0].metadata;
    expect(meta.groupId).toBe('g-1');
    expect(await markedLineIdsInTx(tx, ORG, [{ id: l, bookingId: a }])).toEqual(
      new Map([[l, null]]),
    );
    await client.query('UPDATE pos_ticket_lines SET booking_id = NULL WHERE id = $1', [l]);
    expect(await liveSaleMarkInTx(tx, ORG, a)).toBeNull();
  });

  it('survives the agenda writes: reschedule (group keys stripped), visit restamp and a metadata patch', async () => {
    const t = await sale(1);
    const l = await line(1, t, null);
    const a = await booking(1, { meta: { groupId: 'g', groupSeq: 0, groupLength: 1 } });
    await client.query('UPDATE pos_ticket_lines SET booking_id = $1 WHERE id = $2', [a, l]);
    const mark = { ticketId: t, humanId: 'POS-2026-00101', lineId: l, at: NOW.toISOString() };
    await writeSaleMarkInTx(tx, ORG, a, { issuedAtSale: mark });
    // The same jsonb expressions scheduling-bookings.service.ts uses: GROUP_KEYS_STRIPPED
    // (reschedule out of a visit), the visit restamp, and patchBooking's metadata merge.
    await client.query(
      `UPDATE sched_bookings SET start_time = start_time + interval '1 day',
         metadata = coalesce(metadata, '{}'::jsonb) - 'groupId' - 'groupSeq' - 'groupLength' WHERE id = $1`,
      [a],
    );
    await client.query(
      `UPDATE sched_bookings SET metadata = coalesce(metadata, '{}'::jsonb) || '{"groupId":"g2","groupSeq":1}'::jsonb WHERE id = $1`,
      [a],
    );
    await client.query(
      `UPDATE sched_bookings SET product_id = $2, metadata = coalesce(metadata, '{}'::jsonb) || '{"note":"x"}'::jsonb WHERE id = $1`,
      [a, uuid(55)],
    );
    expect(await liveSaleMarkInTx(tx, ORG, a)).toEqual(mark);
  });

  it('a void clears the marks naming its sale and reports which carried issuedTwice', async () => {
    const t = await sale(1);
    const mark = { ticketId: t, humanId: 'POS-2026-00101', lineId: uuid(201), at: '' };
    const a = await booking(1, { meta: { issuedAtSale: mark, issuedTwice: mark, groupId: 'g' } });
    const b = await booking(2, { status: 'completed', meta: { issuedAtSale: mark } });
    await booking(3, { meta: { issuedAtSale: { ...mark, ticketId: uuid(999) } } });
    const items = [{ itemId: uuid(70), qty: 2, qtyConsumption: 2 }];
    const d = await booking(4, { meta: { issuedInPartAtSale: { ...mark, items } } });
    const cleared = await clearSaleMarksInTx(tx, ORG, t);
    expect(cleared.map((c) => [c.id, c.twice, c.part]).sort()).toEqual(
      [
        [a, true, null],
        [b, false, null],
        [d, false, items],
      ].sort(),
    );
    expect(await livePartMarkInTx(tx, ORG, d)).toBeNull();
    const left = (
      await client.query<{ id: string; metadata: Record<string, unknown> }>(
        "SELECT id, metadata FROM sched_bookings WHERE metadata ? 'issuedAtSale'",
      )
    ).rows;
    expect(left.map((r) => r.id)).toEqual([uuid(3)]);
    const kept = (
      await client.query<{ metadata: Record<string, unknown> }>(
        'SELECT metadata FROM sched_bookings WHERE id = $1',
        [a],
      )
    ).rows[0].metadata;
    expect(kept).toEqual({ groupId: 'g' });
  });
});

describe('assertLineBookingsInTx (submit, FR-006)', () => {
  const svcLine = (bookingId: string) => ({ kind: 'service', bookingId, planId: null });
  const client = { partyId: PARTY, crmContactId: null };
  it('passes the appointment the sale is for', async () => {
    const a = await booking(1);
    await expect(assertLineBookingsInTx(tx, ORG, [svcLine(a)], client)).resolves.toBeUndefined();
  });
  it('refuses a foreign or missing appointment', async () => {
    await expect(
      assertLineBookingsInTx(tx, ORG, [svcLine(uuid(77))], client),
    ).rejects.toMatchObject({
      code: 'booking_not_found',
    });
  });
  it('refuses another client’s appointment', async () => {
    const a = await booking(1, { partyId: OTHER_PARTY });
    await expect(assertLineBookingsInTx(tx, ORG, [svcLine(a)], client)).rejects.toMatchObject({
      code: 'booking_other_client',
    });
  });
  it('a client-less sale may charge a contact-only appointment (agenda handoff today)', async () => {
    const a = await booking(1, { partyId: null, contact: CONTACT });
    await expect(
      assertLineBookingsInTx(tx, ORG, [svcLine(a)], { partyId: null, crmContactId: null }),
    ).resolves.toBeUndefined();
  });
  it('refuses a cancelled or rejected appointment', async () => {
    const a = await booking(1, { status: 'cancelled' });
    await expect(assertLineBookingsInTx(tx, ORG, [svcLine(a)], client)).rejects.toMatchObject({
      code: 'booking_dead',
    });
  });
  it('refuses an appointment a live sale already charges, naming that sale', async () => {
    const a = await booking(1);
    await line(1, await sale(1), a);
    await expect(assertLineBookingsInTx(tx, ORG, [svcLine(a)], client)).rejects.toMatchObject({
      code: 'booking_already_charged',
      message: expect.stringContaining('POS-2026-00101'),
    });
  });
  it('a product line may sit on an already charged appointment (gift on the visit)', async () => {
    const a = await booking(1);
    await line(1, await sale(1), a);
    await expect(
      assertLineBookingsInTx(tx, ORG, [{ kind: 'product', bookingId: a, planId: null }], client),
    ).resolves.toBeUndefined();
  });
});
