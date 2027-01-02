import '$server/test-utils/stock-work-unit-boundary';
import { randomUUID } from 'node:crypto';
import { getSlotsForEventType } from './scheduling-slots.service';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import {
  schedBookingProducts,
  schedBookings,
  schedClosures,
  schedBookingStatusLog,
  schedEventTypes,
  schedEventTypeResources,
  schedLinks,
  schedResources,
  schedSchedules,
  schedAvailability,
} from '$server/db/pg-scheduling-schema';
import {
  crmActivities,
  crmContactIdentities,
  crmContacts,
  tagLinks,
} from '$server/db/pg-crm-schema';
import { finProducts } from '$server/db/pg-finance-schema';
import { parties } from '$server/db/pg-party-schema';
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import {
  schedReconfirmCases,
  schedReconfirmEvents,
  schedReminders,
} from '$server/db/pg-reminders-schema';
import { salesOrders } from '$server/db/pg-sales-schema';
import { stkAccruals } from '$server/db/pg-schema/stock';
import { hrEmployees, hrHolidays, hrLeaveRequests, hrSettings } from '$server/db/pg-hr-schema';

// Real withOrgCore, app_ledger role, RLS and scheduling SQL. Only unrelated effect adapters
// are synthetic; `emitHubEvent` is also the pause point: it runs inside the booking
// transaction after the insert, so a paused create holds its locks without committing.
const hooks = vi.hoisted(() => ({ emit: vi.fn(), notify: vi.fn() }));
vi.mock('$server/db/pg-client', async (original) => ({
  ...(await original<typeof import('$server/db/pg-client')>()),
  getCoreDb: () => db,
}));
vi.mock('./modules.service', async (original) => ({
  ...(await original<typeof import('./modules.service')>()),
  isModuleEnabled: vi.fn(async (_ctx, moduleId) => moduleId === 'scheduling'),
}));
vi.mock('./doors.service', () => ({ bumpDoorStat: vi.fn() }));
vi.mock('./inbox/inbox.service', () => ({ upsertNotification: hooks.notify }));
vi.mock('$server/events/emit', () => ({ emitHubEvent: hooks.emit }));
vi.mock('./finance.service', () => ({
  getFinSettings: async () => ({ timezone: 'America/Lima' }),
}));
vi.mock('./tag-links.service', () => ({ getTagLinks: vi.fn(), getContactTagsBulk: vi.fn() }));
vi.mock('./custom-properties.service', () => ({ putCustomPropertyValueInTx: vi.fn() }));
vi.mock('./stock-accruals.service', () => ({
  accrueConsumption: vi.fn(),
  accrualSummaryForSources: vi.fn(),
  releaseAccruals: vi.fn(),
}));
vi.mock('./activity.service', () => ({ recordAuditInTx: vi.fn() }));
vi.mock('./pos-packages.service', () => ({
  getGrant: vi.fn(),
  redeemSessionInTx: vi.fn(),
  reverseRedemptionInTx: vi.fn(),
}));
vi.mock('./pos-accounts.service', () => ({ getPlan: vi.fn() }));
vi.mock('./crm-contact-ensure', () => ({ ensureCrmContact: vi.fn() }));
vi.mock('./pos-accounts.logic', () => ({ grantToday: vi.fn() }));
import {
  BookingConflictError,
  SlotUnavailableError,
  addServiceToVisit,
  createBooking,
  createBookingGroup,
  createBookingSeries,
  patchBooking,
  type CreateBookingInput,
  lockResourcesForWrite,
  removeServiceFromVisit,
  reorderVisit,
  previewAssistantBooking,
  previewAssistantReschedule,
  rescheduleAssistantBooking,
  rescheduleBooking,
} from './scheduling-bookings.service';
import { bookSiteSession, siteSessionSlots } from './scheduling-public.service';

const databaseUrl = testDatabaseUrl();
if (process.env.REQUIRE_QA_NATIVE_POSTGRES && !databaseUrl)
  throw new Error('REQUIRE_QA_NATIVE_POSTGRES requires explicit HUB_TEST_DB_URL');
if (databaseUrl) {
  const target = new URL(databaseUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || !target.port)
    throw new Error('Calendar lock qualification requires an explicit loopback PostgreSQL port');
}
const schema = `sched_lock_${randomUUID().replaceAll('-', '')}`;
const application = `sched-lock-native-${randomUUID()}`;
const owner = databaseUrl
  ? postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} })
  : null;
const app = databaseUrl
  ? postgres(databaseUrl, {
      max: 6,
      prepare: false,
      onnotice: () => {},
      connection: { search_path: `${schema},pg_catalog`, application_name: application },
    })
  : null;
const db = app ? drizzle(app) : null;
const org = 'fixture-org';
const profile = '10000000-0000-4000-8000-000000000001';
// Ascending ids: R1 < R2, so "R2 then R1" is the reverse of the lock order.
const R1 = '20000000-0000-4000-8000-000000000001';
const R2 = '20000000-0000-4000-8000-000000000002';
const eventType = '30000000-0000-4000-8000-000000000001';
const schedule = '50000000-0000-4000-8000-000000000001';
const contact = '40000000-0000-4000-8000-000000000001';
// What the agent route sends on confirm (`booking-create/+server.ts`).
const agent = (extra: Partial<CreateBookingInput> = {}): CreateBookingInput => ({
  eventTypeId: eventType,
  start: slot,
  attendeeName: 'First',
  crmContactId: contact,
  strictContactReference: true,
  bypassRules: true,
  replayDuplicate: true,
  ...extra,
});
// 2030-01-07 is a Monday; 10:00 in Lima is 15:00Z.
const slot = new Date('2030-01-07T15:00:00Z');
const later = new Date('2030-01-07T17:00:00Z');
const hour = 60 * 60_000;
const ctx = { db: db as unknown as CoreCtx['db'], tenantId: org, profileId: profile };
const tables = [
  schedBookings,
  schedClosures,
  schedBookingStatusLog,
  schedEventTypes,
  schedEventTypeResources,
  schedLinks,
  schedResources,
  schedSchedules,
  schedAvailability,
  crmContacts,
  crmActivities,
  crmContactIdentities,
  finProducts,
  parties,
  hrEmployees,
  hrHolidays,
  hrLeaveRequests,
  hrSettings,
  posTickets,
  posTicketLines,
  salesOrders,
  schedBookingProducts,
  schedReconfirmCases,
  schedReconfirmEvents,
  schedReminders,
  stkAccruals,
  tagLinks,
];
let created = false;
const releases = new Set<() => void>();

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((done) => (open = done));
  releases.add(open);
  return { opened, open };
}

/** Starts a create that stops inside its transaction, after its insert, holding its locks. */
async function pausedCreate(start = slot, extra: Partial<CreateBookingInput> = {}) {
  const reached = gate();
  const release = gate();
  hooks.emit.mockImplementationOnce(async () => {
    reached.open();
    await release.opened;
  });
  const done = createBooking(ctx, {
    eventTypeId: eventType,
    start,
    attendeeName: 'First',
    ...extra,
  });
  await Promise.race([reached.opened, done]);
  return { done, release: release.open };
}

/** 'blocked' once a second writer waits on a PostgreSQL lock, 'settled' if it finished first. */
async function blockedOrSettled(task: Promise<unknown>): Promise<'blocked' | 'settled'> {
  let settled = false;
  task.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let attempt = 0; attempt < 250; attempt++) {
    if (settled) return 'settled';
    const [row] = await owner!`select count(*)::int as n from pg_stat_activity
      where application_name=${application} and wait_event_type='Lock'`;
    if (row.n >= 1) return 'blocked';
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('the second writer neither waited on a lock nor finished');
}

async function lockWaiters() {
  const [row] = await owner!`select count(*)::int as n from pg_stat_activity
    where application_name=${application} and wait_event_type='Lock'`;
  return row.n as number;
}

async function seedBooking(start: Date, resource = R1) {
  const id = randomUUID();
  await app!`insert into sched_bookings(id,org_id,uid,event_type_id,resource_id,start_time,end_time,
    status,metadata,source,created_at,updated_at)
    values(${id},${org},${id},${eventType},${resource},${start.toISOString()},
      ${new Date(start.getTime() + hour).toISOString()},'accepted','{}'::jsonb,'internal',now(),now())`;
  return id;
}

async function bookingsAt(start: Date) {
  return app!`select id,resource_id from sched_bookings
    where start_time=${start.toISOString()} and status in ('accepted','pending')`;
}

describe.skipIf(!databaseUrl)('calendar writers against native PostgreSQL', () => {
  beforeAll(async () => {
    await owner!
      .unsafe(`do $$ begin create role app_ledger nologin noinherit nosuperuser nobypassrls;
      exception when duplicate_object then null; end $$`);
    await owner!.unsafe(`create schema "${schema}"`);
    created = true;
    await owner!.unsafe(`grant usage on schema "${schema}" to app_ledger`);
    for (const table of tables) {
      const config = getTableConfig(table);
      const columns = config.columns.map((column) => `"${column.name}" ${column.getSQLType()}`);
      await owner!.unsafe(`create table "${schema}"."${config.name}" (${columns.join(',')})`);
      await owner!
        .unsafe(`grant select,insert,update,delete on "${schema}"."${config.name}" to app_ledger;
        alter table "${schema}"."${config.name}" enable row level security;
        alter table "${schema}"."${config.name}" force row level security;
        create policy fixture_org_guc on "${schema}"."${config.name}" for all to app_ledger
          using(org_id::text=current_setting('app.current_org_id',true))
          with check(org_id::text=current_setting('app.current_org_id',true))`);
    }
    // The column projection carries no defaults or indexes; add the ones a create relies on.
    await owner!.unsafe(`set search_path to "${schema}";
      alter table sched_bookings alter column id set default gen_random_uuid(),
        alter column created_at set default now(), alter column updated_at set default now();
      create unique index on sched_bookings(org_id, uid);
      alter table sched_booking_status_log alter column id set default gen_random_uuid(),
        alter column changed_at set default now();
      reset search_path`);
  });
  beforeEach(async () => {
    hooks.emit.mockReset();
    await app!.unsafe(
      'truncate ' + tables.map((table) => '"' + getTableConfig(table).name + '"').join(','),
    );
    await app!`insert into sched_resources(id,org_id,kind,name,timezone,active,metadata,created_at,updated_at)
      values(${R1},${org},'staff','Doctor one','America/Lima',true,'{}'::jsonb,now(),now()),
      (${R2},${org},'staff','Doctor two','America/Lima',true,'{}'::jsonb,now(),now())`;
    await app!`insert into sched_event_types(id,org_id,slug,title,active,length,slot_interval,
      before_buffer,after_buffer,minimum_booking_notice,period_type,requires_confirmation,
      use_custom_schedule,schedule_rules,public,metadata,created_at,updated_at)
      values(${eventType},${org},'consult','Consult',true,60,15,0,0,0,'unlimited',false,
      false,'[]'::jsonb,true,'{}'::jsonb,now(),now())`;
    await app!`insert into sched_event_type_resources(org_id,event_type_id,resource_id)
      values(${org},${eventType},${R1})`;
    await app!`insert into sched_schedules(id,org_id,resource_id,name,timezone,is_default,metadata,created_at,updated_at)
      values(${schedule},${org},${R1},'Hours','America/Lima',true,'{}'::jsonb,now(),now())`;
    await app!`insert into sched_availability(id,org_id,schedule_id,days,start_time,end_time,metadata)
      values(${randomUUID()},${org},${schedule},array[1,2,3,4,5],'08:00','18:00','{}'::jsonb)`;
    await app!`insert into crm_contacts(id,org_id,display_name) values(${contact},${org},'Patient')`;
  });
  afterEach(async () => {
    for (const release of releases) release();
    releases.clear();
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
    try {
      if (created) await owner!.unsafe(`drop schema "${schema}" cascade`);
    } finally {
      await owner?.end({ timeout: 5 });
    }
  });

  async function closeTime(tenantId = org, start = slot, end = later) {
    const id = randomUUID();
    await app!`insert into sched_closures(id,org_id,group_id,starts_at,ends_at,reason,created_at)
      values(${id},${tenantId},${id},${start.toISOString()},${end.toISOString()},'Training',now())`;
    return id;
  }

  it('refuses a stale public offer and leaves nothing written', async () => {
    const end = new Date(+later + hour);
    const query = () => getSlotsForEventType(ctx, eventType, slot, end, { now: new Date(0) });
    expect((await query())?.slots.some(({ start }) => +start === +slot)).toBe(true);
    await closeTime(org, new Date(+slot - hour), later);
    expect((await query())?.slots.map(({ start }) => +start)).toEqual([+later]);
    await expect(
      createBooking(ctx, {
        eventTypeId: eventType,
        start: slot,
        attendeeName: 'Public client',
        source: 'public_link',
      }),
    ).rejects.toMatchObject({ code: 'agenda_closed' });
    expect(await bookingsAt(slot)).toHaveLength(0);
  });

  it('returns one committed booking when the same receipt is retried with another time', async () => {
    const uid = 'site-session:' + randomUUID();
    const request: Partial<CreateBookingInput> = {
      uid,
      source: 'public_link',
      crmContactId: contact,
      strictContactReference: true,
      forceResourceId: R1,
    };
    const first = await pausedCreate(slot, request);
    const retry = createBooking(ctx, { ...request, eventTypeId: eventType, start: later });
    expect(await blockedOrSettled(retry)).toBe('blocked');
    first.release();
    const [saved, replayed] = await Promise.all([first.done, retry]);
    expect(replayed).toMatchObject({
      id: saved.id,
      startTime: slot,
      crmContactId: contact,
      replayed: true,
    });
    expect(await bookingsAt(slot)).toHaveLength(1);
    expect(await bookingsAt(later)).toHaveLength(0);
    expect(hooks.emit).toHaveBeenCalledOnce();
  });

  describe('Site booking through a public link', () => {
    const slug = 'site-consultation';
    const email = 'patient@example.test';
    const phone = '51912345678';
    let bookingRef: string;

    function mondayAt(hourInLima: number, minute = 0) {
      const date = new Date();
      const daysUntilMonday = (8 - date.getUTCDay()) % 7 || 7;
      date.setUTCDate(date.getUTCDate() + daysUntilMonday);
      date.setUTCHours(hourInLima + 5, minute, 0, 0);
      return date;
    }

    async function addLink(tenantId: string, id: string, serviceId: string) {
      await app!`insert into sched_links(id,org_id,slug,title,event_type_ids,active,metadata,created_at,updated_at)
        values(${id},${tenantId},${slug},'Website session',array[${serviceId}::uuid],true,'{}',now(),now())`;
    }

    function lookup(tenantId = org, serviceId = eventType) {
      return siteSessionSlots(slug, tenantId, serviceId, mondayAt(9), mondayAt(14));
    }

    function book(start: Date, serviceId = eventType) {
      return bookSiteSession(slug, org, serviceId, bookingRef, start.toISOString());
    }

    beforeEach(async () => {
      hooks.notify.mockReset();
      bookingRef = randomUUID();
      await addLink(org, '70000000-0000-4000-8000-000000000002', eventType);
      await app!`update crm_contacts set custom_fields=${JSON.stringify({ email, telefono: phone })}::jsonb
        where id=${contact}`;
      await app!`insert into crm_activities(id,org_id,contact_id,kind,data,created_at)
        values(${bookingRef},${org},${contact},'note','{"source":"site_contact_form"}',now())`;
      await app!`update sched_event_types set slot_interval=30, before_buffer=15, after_buffer=15
        where id=${eventType}`;
    });

    it('resolves a shared link name within the configured organization for list and booking', async () => {
      const otherOrg = 'other-fixture-org';
      const otherService = '30000000-0000-4000-8000-000000000002';
      await app!`insert into sched_event_types(id,org_id,slug,title,active,length,public)
        values(${otherService},${otherOrg},'consult','Other session',true,60,true)`;
      await addLink(otherOrg, '70000000-0000-4000-8000-000000000001', otherService);

      await expect(lookup(org, otherService)).resolves.toBeNull();
      await expect(book(mondayAt(9), otherService)).resolves.toBeNull();
      await expect(lookup()).resolves.toContainEqual({
        start: mondayAt(9).toISOString(),
        end: mondayAt(10).toISOString(),
      });
      await expect(book(mondayAt(9))).resolves.toMatchObject({
        orgId: org,
        eventTypeId: eventType,
      });
    });

    it('does not offer or book a priced service, and offers it once the price is zero', async () => {
      const product = randomUUID();
      await app!`insert into fin_products(id,org_id,unit_price,active)
        values(${product},${org},10,true)`;
      await app!`update sched_event_types set product_id=${product} where id=${eventType}`;
      await expect(lookup()).resolves.toBeNull();
      await expect(book(mondayAt(9))).resolves.toBeNull();

      await app!`update fin_products set unit_price=0 where id=${product}`;
      await expect(lookup()).resolves.not.toBeNull();
    });

    it.each([
      { label: 'requires confirmation', confirmation: true, length: 60 },
      { label: 'lasts less than one hour', confirmation: false, length: 30 },
    ])('does not offer or book a service that $label', async ({ confirmation, length }) => {
      await app!`update sched_event_types set requires_confirmation=${confirmation}, length=${length}
        where id=${eventType}`;
      await expect(lookup()).resolves.toBeNull();
      await expect(book(mondayAt(9))).resolves.toBeNull();
    });

    it('persists contact details, creates a manager notice and writes only one booking for a replay', async () => {
      const first = await book(mondayAt(9));
      const retry = await book(mondayAt(13));
      expect(first).toMatchObject({
        attendeeEmail: email,
        attendeePhone: phone,
        crmContactId: contact,
      });
      expect(retry).toMatchObject({ id: first!.id, startTime: mondayAt(9), replayed: true });
      expect(
        await app!`select attendee_email, attendee_phone, crm_contact_id from sched_bookings`,
      ).toEqual([{ attendee_email: email, attendee_phone: phone, crm_contact_id: contact }]);
      expect(hooks.notify).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: org }),
        expect.objectContaining({
          scope: 'role',
          capability: 'scheduling:manage',
          subjectId: first!.id,
          title: 'Nueva reserva en línea',
          dedupeKey: `public-booking:${first!.id}`,
        }),
      );
    });

    it('lists the first start after a 10:00 booking as 11:30', async () => {
      await seedBooking(mondayAt(10));
      const slots = await siteSessionSlots(slug, org, eventType, mondayAt(11), mondayAt(14));
      expect(slots?.[0]?.start).toBe(mondayAt(11, 30).toISOString());
    });

    it('refuses 11:15 and accepts 11:30 after a 10:00 booking', async () => {
      await seedBooking(mondayAt(10));
      await expect(book(mondayAt(11, 15))).rejects.toBeInstanceOf(SlotUnavailableError);
      await expect(book(mondayAt(11, 30))).resolves.toMatchObject({
        startTime: mondayAt(11, 30),
      });
    });
  });

  it('requires a separate confirmation for staff using the conflict override', async () => {
    const id = await closeTime();
    const input = {
      eventTypeId: eventType,
      start: slot,
      attendeeName: 'Staff booking',
      source: 'internal' as const,
      forceResourceId: R1,
      bypassRules: true,
      overrideConflicts: true,
    };
    await expect(createBooking(ctx, input)).rejects.toMatchObject({
      code: 'agenda_closed',
      closures: [expect.objectContaining({ id, reason: 'Training' })],
    });
    expect(await bookingsAt(slot)).toHaveLength(0);
    await createBooking(ctx, { ...input, confirmedClosureIds: [id] });
    expect(await bookingsAt(slot)).toHaveLength(1);
  });

  it('requires confirmation for a move and allows editing an existing visit at the same time', async () => {
    const moving = await seedBooking(later);
    const id = await closeTime();
    const input = { start: slot, end: new Date(+slot + hour), overrideConflicts: true };
    await expect(patchBooking(ctx, moving, input)).rejects.toMatchObject({ code: 'agenda_closed' });
    expect(await bookingsAt(later)).toHaveLength(1);
    await patchBooking(ctx, moving, { ...input, confirmedClosureIds: [id] });
    expect(await bookingsAt(slot)).toHaveLength(1);
    await expect(
      patchBooking(ctx, moving, { start: input.start, end: input.end, notes: 'Updated' }),
    ).resolves.toMatchObject({ id: moving, notes: 'Updated' });
  });

  it('ignores another organization’s closure for offers and writes', async () => {
    await closeTime('another-fixture-org');
    const offered = await getSlotsForEventType(ctx, eventType, slot, later);
    expect(offered?.slots.some(({ start }) => +start === +slot)).toBe(true);
    await createBooking(ctx, { eventTypeId: eventType, start: slot, attendeeName: 'Patient' });
    expect(await bookingsAt(slot)).toHaveLength(1);
  });

  it('checks the entire window when creating or growing a multi-service visit', async () => {
    const before = new Date(+slot - hour);
    const id = await closeTime();
    await expect(
      createBookingGroup(ctx, {
        eventTypeIds: [eventType, eventType],
        start: before,
        attendeeName: 'Group client',
        source: 'internal',
        forceResourceId: R1,
        overrideConflicts: true,
      }),
    ).rejects.toMatchObject({ code: 'agenda_closed' });
    expect(await bookingsAt(before)).toHaveLength(0);

    const anchor = await seedBooking(before);
    await expect(
      addServiceToVisit(ctx, anchor, eventType, { overrideConflicts: true }),
    ).rejects.toMatchObject({ code: 'agenda_closed' });
    expect(await bookingsAt(before)).toHaveLength(1);
    await addServiceToVisit(ctx, anchor, eventType, {
      overrideConflicts: true,
      confirmedClosureIds: [id],
    });
    expect(await bookingsAt(before)).toHaveLength(2);
    const [lastEnd] = await app!`select max(end_time) as end_time from sched_bookings`;
    expect(new Date(lastEnd.end_time).toISOString()).toBe(new Date(+slot + hour).toISOString());
  });

  it('names all closed series dates without booking any occurrence', async () => {
    const next = new Date(+slot + 24 * hour);
    const id = await closeTime();
    const nextId = await closeTime(org, next, new Date(+next + hour));
    await expect(
      createBookingSeries(ctx, {
        eventTypeId: eventType,
        slots: [slot, next],
        attendeeName: 'Series patient',
      }),
    ).rejects.toMatchObject({ code: 'agenda_closed', closures: [{ id }, { id: nextId }] });
    expect(await bookingsAt(slot)).toHaveLength(0);
    expect(await bookingsAt(next)).toHaveLength(0);
  });

  it('refuses assistant placement on preview or save, even if a caller passes confirmation', async () => {
    const moving = await seedBooking(later);
    const preview = await previewAssistantReschedule(ctx, moving, { start: slot });
    const id = await closeTime();
    await expect(previewAssistantBooking(ctx, agent())).rejects.toMatchObject({
      code: 'agenda_closed',
    });
    const request = {
      start: slot,
      expectedUpdatedAt: new Date(preview.expectedUpdatedAt),
      confirmedClosureIds: [id],
    };
    await expect(rescheduleAssistantBooking(ctx, moving, request)).rejects.toMatchObject({
      code: 'agenda_closed',
    });
    expect(await bookingsAt(later)).toHaveLength(1);
  });

  it('two creates for one resource and start: exactly one books, the other is refused', async () => {
    const first = await pausedCreate();
    const second = createBooking(ctx, { eventTypeId: eventType, start: slot, attendeeName: 'B' });
    const state = await blockedOrSettled(second);
    first.release();
    const results = await Promise.allSettled([first.done, second]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(SlotUnavailableError);
    expect(await bookingsAt(slot)).toHaveLength(1);
    // The second writer waited on the lock, not on luck.
    expect(state).toBe('blocked');
  });

  it('a create racing a human reschedule onto the same slot: exactly one lands', async () => {
    const moving = await seedBooking(later);
    const first = await pausedCreate();
    const move = rescheduleBooking(ctx, moving, {
      start: slot,
      end: new Date(slot.getTime() + hour),
    });
    const state = await blockedOrSettled(move);
    first.release();
    const results = await Promise.allSettled([first.done, move]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(BookingConflictError);
    expect(await bookingsAt(slot)).toHaveLength(1);
    // The second writer waited on the lock, not on luck.
    expect(state).toBe('blocked');
  });

  it('a create racing an assistant reschedule onto the same slot: exactly one lands', async () => {
    const moving = await seedBooking(later);
    const preview = await previewAssistantReschedule(ctx, moving, { start: slot });
    const first = await pausedCreate();
    const move = rescheduleAssistantBooking(ctx, moving, {
      start: slot,
      expectedUpdatedAt: new Date(preview.expectedUpdatedAt),
    });
    const state = await blockedOrSettled(move);
    first.release();
    const results = await Promise.allSettled([first.done, move]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    const reason = (results[1] as PromiseRejectedResult).reason;
    expect(reason instanceof SlotUnavailableError || reason instanceof BookingConflictError).toBe(
      true,
    );
    expect(await bookingsAt(slot)).toHaveLength(1);
    // The second writer waited on the lock, not on luck.
    expect(state).toBe('blocked');
  });

  it('an overridden create does not wait and lands on top, as staff asked', async () => {
    const first = await pausedCreate();
    const forced = createBooking(ctx, {
      eventTypeId: eventType,
      start: slot,
      attendeeName: 'Walk-in',
      forceResourceId: R1,
      overrideConflicts: true,
    });
    const state = await blockedOrSettled(forced);
    first.release();
    const results = await Promise.allSettled([first.done, forced]);
    expect(state).toBe('settled');
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await bookingsAt(slot)).toHaveLength(2);
  });

  it('previews take no lock and answer while a writer holds the resource', async () => {
    const moving = await seedBooking(later);
    const first = await pausedCreate();
    const reads = Promise.all([
      previewAssistantBooking(ctx, {
        eventTypeId: eventType,
        start: new Date(slot.getTime() + hour),
      }),
      previewAssistantReschedule(ctx, moving, { start: new Date(slot.getTime() + hour) }),
    ]);
    const state = await blockedOrSettled(reads);
    first.release();
    await first.done;
    expect(state).toBe('settled');
    const [booking, move] = await reads;
    expect(booking.reservesSlot).toBe(false);
    expect(move.reservesSlot).toBe(false);
  });

  it('removing a service while another person reorders the same visit: both finish', async () => {
    // A third transaction holds the visit's first row. The reorder queues on it, then the removal
    // of the LAST service. Had the removal taken its own row first, the reorder would get the
    // first two and wait for the third, while the removal waits for the first: a deadlock.
    const ids = [1, 2, 3].map((n) => `60000000-0000-4000-8000-00000000000${n}`);
    const group = randomUUID();
    for (const [groupSeq, id] of ids.entries())
      await app!`insert into sched_bookings(id,org_id,uid,event_type_id,resource_id,start_time,end_time,
        status,metadata,source,created_at,updated_at)
        values(${id},${org},${id},${eventType},${R1},${slot.toISOString()},${later.toISOString()},'accepted',
          ${JSON.stringify({ groupId: group, groupSeq, groupLength: 40 })}::jsonb,'internal',now(),now())`;
    const held = gate();
    const holding = gate();
    const holder = app!.begin(async (tx) => {
      await tx`select id from sched_bookings where id=${ids[0]} for update`;
      holding.open();
      await held.opened;
    });
    await holding.opened;
    const reorder = reorderVisit(ctx, group, [ids[1], ids[0], ids[2]]);
    while ((await lockWaiters()) < 1) await new Promise((done) => setTimeout(done, 20));
    const removal = removeServiceFromVisit(ctx, ids[2]);
    while ((await lockWaiters()) < 2) await new Promise((done) => setTimeout(done, 20));
    held.open();
    const results = await Promise.allSettled([holder, reorder, removal]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    const left = await app!`select id from sched_bookings order by metadata->>'groupSeq'`;
    expect(left.map((r) => r.id)).toEqual([ids[1], ids[0]]);
  });

  it('two writers locking overlapping resources in opposite input order both finish', async () => {
    // A third transaction holds R1, so the other two queue on it in a known order: the first
    // asks for [R1, R2]; the second for [R2, R1]. Unsorted, the second would take R2 and wait
    // on R1 while the first, granted R1, waits on R2: a deadlock PostgreSQL aborts.
    const held = gate();
    const holding = gate();
    const holder = ctx.db.transaction(async (tx) => {
      await lockResourcesForWrite(tx, org, [R1]);
      holding.open();
      await held.opened;
    });
    await holding.opened;
    const forward = ctx.db.transaction((tx) => lockResourcesForWrite(tx, org, [R1, R2]));
    while ((await lockWaiters()) < 1) await new Promise((done) => setTimeout(done, 20));
    const reverse = ctx.db.transaction((tx) => lockResourcesForWrite(tx, org, [R2, R1]));
    while ((await lockWaiters()) < 2) await new Promise((done) => setTimeout(done, 20));
    held.open();
    const results = await Promise.allSettled([holder, forward, reverse]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
  });

  it('a repeated agent booking returns the first booking and creates one row', async () => {
    const first = await createBooking(ctx, agent());
    const again = await createBooking(ctx, agent());
    expect(first.replayed).toBeUndefined();
    expect(again).toMatchObject({ id: first.id, replayed: true });
    expect(await bookingsAt(slot)).toHaveLength(1);
  });

  it('a concurrent agent repeat waits for the first and returns it', async () => {
    const first = await pausedCreate(slot, agent());
    const repeat = createBooking(ctx, agent());
    const state = await blockedOrSettled(repeat);
    first.release();
    const [made, replayed] = await Promise.all([first.done, repeat]);
    expect(replayed).toMatchObject({ id: made.id, replayed: true });
    expect(await bookingsAt(slot)).toHaveLength(1);
    expect(state).toBe('blocked');
  });

  it('the same contact, service and start with other details is refused', async () => {
    const first = await createBooking(ctx, agent());
    await expect(createBooking(ctx, agent({ attendeeName: 'Someone else' }))).rejects.toMatchObject(
      { name: 'BookingConflictError', conflicts: [{ id: first.id }] },
    );
    expect(await bookingsAt(slot)).toHaveLength(1);
  });

  it('a retry with reworded notes replays and keeps the stored notes', async () => {
    const first = await createBooking(ctx, agent({ notes: 'first visit, botox' }));
    const again = await createBooking(ctx, agent({ notes: 'Botox - first time' }));
    expect(again).toMatchObject({ id: first.id, replayed: true, notesNotApplied: true });
    expect(again.notes).toBe('first visit, botox');
    const same = await createBooking(ctx, agent({ notes: 'first visit, botox' }));
    expect(same.notesNotApplied).toBeUndefined();
    expect(await bookingsAt(slot)).toHaveLength(1);
  });

  it('a phone-only repeat replays; another start or no contact and no phone books as before', async () => {
    const byPhone = { crmContactId: null, attendeePhone: '+51 999 888 777' };
    const first = await createBooking(ctx, agent(byPhone));
    const again = await createBooking(ctx, agent({ ...byPhone, attendeePhone: '51999888777' }));
    expect(again).toMatchObject({ id: first.id, replayed: true });
    const other = await createBooking(ctx, agent({ ...byPhone, start: later }));
    expect(other.id).not.toBe(first.id);
    await expect(
      createBooking(ctx, agent({ crmContactId: null, attendeePhone: null })),
    ).rejects.toBeInstanceOf(SlotUnavailableError);
    expect(await bookingsAt(slot)).toHaveLength(1);
    expect(await bookingsAt(later)).toHaveLength(1);
  });
});
