import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, type AnyPgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { crmContacts } from '$server/db/pg-crm-schema';
import { schedBookings, schedEventTypes } from '$server/db/pg-scheduling-schema';

/** The client list of the appointment page on real SQL (PGlite): its reads, its endpoint, its load. */

const client = new PGlite();
const db = drizzle(client);
const ORG = 'org-a';
const OTHER = 'org-b';
const h = vi.hoisted(() => ({
  on: 'org-a',
  org: 'org-a',
  owner: undefined as string | undefined,
  denied: new Set<string>(),
  off: new Set<string>(),
}));
const ctxOf = (tenantId: string) => ({ db, tenantId }) as unknown as CoreCtx;

vi.mock('$env/dynamic/private', () => ({
  env: {
    get HUB_APPOINTMENT_JOURNEY_ORG_IDS() {
      return h.on;
    },
  },
}));
vi.mock('$server/db/with-org-core', async (original) => ({
  ...(await original<typeof import('$server/db/with-org-core')>()),
  withOrgCore: (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) => db.transaction(fn),
}));
vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: async (_l: unknown, module: string) =>
    h.denied.has(module) ? { denied: module, verb: 'view' } : ctxOf(h.org),
  isDenied: (v: unknown) => !!v && typeof v === 'object' && 'denied' in v,
}));
vi.mock('$server/services/rbac.service', () => ({
  ownerFilter: async () => h.owner,
  requireOrgCapability: async () => undefined,
}));
vi.mock('$server/services/modules.service', () => ({
  isModuleEnabled: async (_ctx: unknown, module: string) => !h.off.has(module),
}));
vi.mock('$server/services/scheduling.service', () => ({
  listResources: async () => [],
  listEventTypes: async () => [],
}));
vi.mock('$server/services/calendar-window.service', () => ({
  loadCalendarWindow: async () => ({ bookings: [], closures: [] }),
}));

import { listBookedClients, listUnbookedClients } from './appointment-journey.service';
import { GET } from '../../routes/api/pos/journey/clients/+server';
import { load } from '../../routes/(app)/pos/journey/+page.server';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [ME, COLLEAGUE, SERVICE] = [90, 91, 80].map(id);
const FROM = new Date('2030-01-07T00:00:00Z');
let next = 100;

async function contact(
  name: string,
  over: { org?: string; party?: string; owner?: string; deleted?: boolean } = {},
) {
  const key = id(next++);
  await client.query(
    `insert into crm_contacts (id, org_id, display_name, party_id, owner_id, deleted_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      key,
      over.org ?? ORG,
      name,
      over.party ?? null,
      over.owner ?? null,
      over.deleted ? '2029-01-01' : null,
    ],
  );
  return key;
}
async function book(over: { org?: string; contact?: string; party?: string; name?: string }) {
  const key = id(next++);
  await client.query(
    `insert into sched_bookings (id, org_id, event_type_id, status, start_time, end_time,
       attendee_name, crm_contact_id, party_id, metadata)
     values ($1, $2, $3, 'accepted', '2030-01-08T15:00Z', '2030-01-08T16:00Z', $4, $5, $6, '{}')`,
    [key, over.org ?? ORG, SERVICE, over.name ?? null, over.contact ?? null, over.party ?? null],
  );
  return key;
}
const names = (list: { name: string | null }[]) => list.map((c) => c.name);

beforeAll(async () => {
  for (const table of [crmContacts, schedBookings, schedEventTypes] as AnyPgTable[]) {
    const { name, columns } = getTableConfig(table);
    await client.exec(
      `create table "${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(',')})`,
    );
  }
}, 30_000);
afterAll(() => client.close());
beforeEach(async () => {
  Object.assign(h, { on: ORG, org: ORG, owner: undefined });
  h.denied.clear();
  h.off.clear();
  await client.exec(`
    truncate crm_contacts, sched_bookings, sched_event_types;
    insert into sched_event_types (id, org_id, title) values ('${SERVICE}', '${ORG}', 'Consultation');
  `);
});

describe('the two reads', () => {
  it('never return a client of another organization', async () => {
    const mine = await contact('Ana');
    await contact('Stranger', { org: OTHER });
    const theirs = await contact('Booked stranger', { org: OTHER });
    await book({ org: OTHER, contact: theirs, name: 'Booked stranger' });
    // A visit of this organization that names a foreign contact takes nothing from it.
    await book({ contact: theirs });
    // A foreign visit does not hide a client of this organization.
    await book({ org: OTHER, contact: mine });

    expect(names((await listUnbookedClients(ctxOf(ORG), { from: FROM })).clients)).toEqual(['Ana']);
    expect(names(await listBookedClients(ctxOf(ORG), FROM))).toEqual([null]);
  });

  it('"own records only" keeps the clients of colleagues and deleted ones out', async () => {
    await contact('Mine', { owner: ME });
    await contact('Theirs', { owner: COLLEAGUE });
    await contact('Nobody’s');
    await contact('Deleted', { owner: ME, deleted: true });
    const list = await listUnbookedClients(ctxOf(ORG), { from: FROM, ownerId: ME });
    expect(names(list.clients)).toEqual(['Mine']);
  });

  it('one person with two contact records is one row, and pages do not count them twice', async () => {
    const [party, full] = [id(70), 41];
    await contact('Aa first', { party });
    await contact('Zz second', { party });
    for (let i = 0; i < full; i++) await contact(`B ${String(i).padStart(2, '0')}`);
    const first = await listUnbookedClients(ctxOf(ORG), { from: FROM });
    const rest = await listUnbookedClients(ctxOf(ORG), { from: FROM, offset: first.nextOffset! });
    const keys = [...first.clients, ...rest.clients].map((c) => c.key);
    expect(first.clients).toHaveLength(40);
    expect(keys).toHaveLength(full + 1);
    expect(new Set(keys).size).toBe(keys.length);
    expect(first.clients[0].name).toBe('Aa first');
    expect(rest.nextOffset).toBeNull();
  });

  it('a visit on one contact record of a person keeps the other record out of "nothing booked"', async () => {
    const party = id(71);
    const a = await contact('Valeria', { party });
    await contact('Valeria R.', { party });
    // The visit names only the contact; the person is known through it.
    const visit = await book({ contact: a });
    const [booked] = await listBookedClients(ctxOf(ORG), FROM);
    expect(booked).toMatchObject({ key: party, visits: [{ id: visit }] });
    expect((await listUnbookedClients(ctxOf(ORG), { from: FROM })).clients).toEqual([]);
  });
});

describe('GET /api/pos/journey/clients', () => {
  const get = (search = '') =>
    GET({
      locals: {},
      url: new URL(`http://hub.test/api/pos/journey/clients${search}`),
    } as unknown as Parameters<typeof GET>[0]) as Promise<Response>;

  it('answers for the signed-in organization and keeps to own records', async () => {
    await contact('Mine', { owner: ME });
    await contact('Theirs', { owner: COLLEAGUE });
    await contact('Stranger', { org: OTHER, owner: ME });
    h.owner = ME;
    const body = await (await get()).json();
    expect(names(body.clients)).toEqual(['Mine']);
    expect(body.nextOffset).toBeNull();
  });

  it('does not exist where the page is off, or without the modules', async () => {
    h.on = OTHER;
    await expect(get()).rejects.toMatchObject({ status: 404 });
    h.on = ORG;
    for (const module of ['pos', 'scheduling']) {
      h.off = new Set([module]);
      await expect(get()).rejects.toMatchObject({ status: 404 });
    }
  });

  it('refuses a role without client or agenda access, and an offset that is no number', async () => {
    for (const module of ['crm', 'scheduling']) {
      h.denied = new Set([module]);
      await expect(get()).rejects.toMatchObject({ status: 403 });
    }
    h.denied.clear();
    await expect(get('?offset=-1')).rejects.toMatchObject({ status: 400 });
    await expect(get('?offset=x')).rejects.toMatchObject({ status: 400 });
  });
});

describe('the page load', () => {
  const open = async () =>
    (await load({ locals: {}, depends: () => {} } as unknown as Parameters<typeof load>[0])) as {
      journey: { clients?: { name: string | null }[]; denied?: string };
    };

  it('lists booked clients first, then the rest, of this organization and own records only', async () => {
    const party = id(72);
    const a = await contact('Booked', { party, owner: COLLEAGUE });
    await contact('Booked again', { party, owner: ME });
    await contact('Mine', { owner: ME });
    await contact('Theirs', { owner: COLLEAGUE });
    await contact('Stranger', { org: OTHER, owner: ME });
    await book({ contact: a, name: 'Booked' });
    h.owner = ME;
    expect(names((await open()).journey.clients!)).toEqual(['Booked', 'Mine']);
  });

  it('is not found where the page is off, and denied without the agenda', async () => {
    h.on = '';
    await expect(open()).rejects.toMatchObject({ status: 404 });
    h.on = ORG;
    h.denied = new Set(['scheduling']);
    expect((await open()).journey).toMatchObject({ denied: 'scheduling' });
  });

  it('without client access it still shows who is booked, and nobody else', async () => {
    await contact('Ana');
    await book({ name: 'Bruno' });
    h.denied = new Set(['crm']);
    expect(names((await open()).journey.clients!)).toEqual(['Bruno']);
  });
});
