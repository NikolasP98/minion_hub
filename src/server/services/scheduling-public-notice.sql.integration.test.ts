// The public site booking path writes its manager notice
// through the real inbox service, the real withOrgCore (connection role `postgres`, then
// `app_ledger` plus the organization setting) and the migrated tables with the tightened rights.
// Only adapters unrelated to the notice are synthetic, as in the repository's own native
// booking test (scheduling-bookings.concurrency.sql.integration.test.ts).
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock('$server/services/modules.service', async (original) => ({
  ...(await original<typeof import('$server/services/modules.service')>()),
  isModuleEnabled: vi.fn(async (_ctx: unknown, moduleId: string) => moduleId === 'scheduling'),
}));
vi.mock('$server/services/doors.service', () => ({ bumpDoorStat: vi.fn() }));
vi.mock('$server/events/emit', () => ({ emitHubEvent: hooks.emit }));
vi.mock('$server/services/finance.service', () => ({
  getFinSettings: async () => ({ timezone: 'America/Lima' }),
}));
vi.mock('$server/services/tag-links.service', () => ({
  getTagLinks: vi.fn(),
  getContactTagsBulk: vi.fn(),
}));
vi.mock('$server/services/custom-properties.service', () => ({
  putCustomPropertyValueInTx: vi.fn(),
}));
vi.mock('$server/services/stock-accruals.service', () => ({
  accrueConsumption: vi.fn(),
  accrualSummaryForSources: vi.fn(),
  releaseAccruals: vi.fn(),
}));
vi.mock('$server/services/activity.service', () => ({ recordAuditInTx: vi.fn() }));
vi.mock('$server/services/pos-packages.service', () => ({
  getGrant: vi.fn(),
  redeemSessionInTx: vi.fn(),
  reverseRedemptionInTx: vi.fn(),
}));
vi.mock('$server/services/pos-accounts.service', () => ({ getPlan: vi.fn() }));
vi.mock('$server/services/crm-contact-ensure', () => ({ ensureCrmContact: vi.fn() }));
vi.mock('$server/services/pos-accounts.logic', () => ({ grantToday: vi.fn() }));
const manager = '00000000-0000-4000-8000-0000000002a1';
const other = '00000000-0000-4000-8000-0000000002a2';
vi.mock('$server/services/rbac.service', () => ({
  listOrgCapabilityKeys: async (_org: string, profile: string) =>
    profile === '00000000-0000-4000-8000-0000000002a1' ? ['scheduling:manage'] : [],
}));

import { getCoreDb } from '$server/db/pg-client';
import { closePgPools } from '$server/db/pg-pool';
import { bookSiteSession } from '$server/services/scheduling-public.service';
import { listFeed } from '$server/services/inbox/inbox.service';

const databaseUrl = process.env.HUB_TEST_DB_URL;
if (process.env.REQUIRE_QA_NATIVE_POSTGRES && !databaseUrl)
  throw new Error('REQUIRE_QA_NATIVE_POSTGRES requires explicit HUB_TEST_DB_URL');
// Full migrated schema only: the ordinary suite skips this file.
const sql = databaseUrl
  ? postgres(databaseUrl, { prepare: false, max: 1, onnotice: () => {} })
  : (null as never);
const org = `item272-public-booking-${randomUUID()}`;
const otherOrg = `${org}-other`;
const slug = `item272-site-${randomUUID()}`;
const resource = randomUUID();
const eventType = randomUUID();
const schedule = randomUUID();
const contact = randomUUID();
const bookingRef = randomUUID();

// Next Monday in Lima (UTC-5), inside the 08:00 to 18:00 fixture hours.
function mondayAt(hourInLima: number) {
  const date = new Date();
  const daysUntilMonday = (8 - date.getUTCDay()) % 7 || 7;
  date.setUTCDate(date.getUTCDate() + daysUntilMonday);
  date.setUTCHours(hourInLima + 5, 0, 0, 0);
  return date;
}

describe.skipIf(!databaseUrl)('public booking notice against native PostgreSQL rights', () => {
  beforeAll(async () => {
    vi.stubEnv('SUPABASE_DB_URL', databaseUrl!);
    await sql`insert into sched_resources(id,org_id,kind,name,timezone,active)
    values(${resource},${org},'staff','Item 272 doctor','America/Lima',true)`;
    await sql`insert into sched_event_types(id,org_id,slug,title,active,length,slot_interval,
    before_buffer,after_buffer,minimum_booking_notice,period_type,requires_confirmation,
    use_custom_schedule,schedule_rules,public)
    values(${eventType},${org},'site-session','Website session',true,60,30,0,0,0,'unlimited',false,
    false,'[]'::jsonb,true)`;
    await sql`insert into sched_event_type_resources(org_id,event_type_id,resource_id)
    values(${org},${eventType},${resource})`;
    await sql`insert into sched_schedules(id,org_id,resource_id,name,timezone,is_default)
    values(${schedule},${org},${resource},'Hours','America/Lima',true)`;
    await sql`insert into sched_availability(id,org_id,schedule_id,days,start_time,end_time)
    values(${randomUUID()},${org},${schedule},array[1,2,3,4,5],'08:00','18:00')`;
    await sql`insert into crm_contacts(id,org_id,display_name,custom_fields)
    values(${contact},${org},'Item 272 patient',
    '{"email":"patient@example.invalid","telefono":"51900000000"}'::jsonb)`;
    await sql`insert into crm_activities(id,org_id,contact_id,kind,data,created_at)
    values(${bookingRef},${org},${contact},'note','{"source":"site_contact_form"}'::jsonb,now())`;
    await sql`insert into sched_links(id,org_id,slug,title,event_type_ids,active)
    values(${randomUUID()},${org},${slug},'Website session',array[${eventType}::uuid],true)`;
  });

  afterAll(async () => {
    await sql`delete from app_notifications where org_id = ${org}`;
    await sql`delete from sched_bookings where org_id = ${org}`;
    await sql`delete from sched_links where org_id = ${org}`;
    await sql`delete from crm_contacts where org_id = ${org}`;
    await sql`delete from sched_resources where org_id = ${org}`;
    await sql`delete from sched_event_types where org_id = ${org}`;
    await closePgPools();
    await sql.end();
    vi.unstubAllEnvs();
  });

  it('the notice rights migration is recorded and app_ledger cannot write outside its organization', async () => {
    expect(
      await sql`select version from hub_migrations where version = '20261229220000'`,
    ).toHaveLength(1);
    const refused = sql.begin(async (tx) => {
      await tx`select set_config('role','app_ledger',true), set_config('app.current_org_id',${org},true)`;
      await tx`insert into app_notifications(scope,org_id,capability,kind,title)
      values('role',${otherOrg},'scheduling:manage','item272.fixture','wrong organization')`;
    });
    await expect(refused).rejects.toMatchObject({ code: '42501' });
    const global = sql.begin(async (tx) => {
      await tx`select set_config('role','app_ledger',true), set_config('app.current_org_id',${org},true)`;
      await tx`insert into app_notifications(scope,kind,title) values('global','item272.fixture','global')`;
    });
    await expect(global).rejects.toMatchObject({ code: '42501' });
  });

  it('a site booking through the public link writes one manager notice that only that organization’s managers read', async () => {
    const warn = vi.spyOn(console, 'warn');
    const first = await bookSiteSession(
      slug,
      org,
      eventType,
      bookingRef,
      mondayAt(9).toISOString(),
    );
    expect(first).toMatchObject({ orgId: org, eventTypeId: eventType, status: 'accepted' });
    expect(warn.mock.calls.flat().join(' ')).not.toContain('could not notify');

    const rows = await sql`select scope, org_id, capability, kind, title, href, subject_type,
    subject_id, dedupe_key from app_notifications where org_id = ${org}`;
    expect(rows).toEqual([
      {
        scope: 'role',
        org_id: org,
        capability: 'scheduling:manage',
        kind: 'scheduling.booking.public',
        title: 'Nueva reserva en línea',
        href: '/scheduling/calendar',
        subject_type: 'scheduling_booking',
        subject_id: first!.id,
        dedupe_key: `public-booking:${first!.id}`,
      },
    ]);

    // The same request again returns the stored booking and adds no second notice.
    const retry = await bookSiteSession(
      slug,
      org,
      eventType,
      bookingRef,
      mondayAt(13).toISOString(),
    );
    expect(retry).toMatchObject({ id: first!.id, replayed: true });
    expect(await sql`select id from app_notifications where org_id = ${org}`).toHaveLength(1);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('could not notify');
    warn.mockRestore();

    const feed = async (tenantId: string, profileId: string) =>
      (
        await listFeed({ db: getCoreDb(), tenantId, profileId } as never, {
          kinds: ['scheduling.booking.public'],
        })
      ).items.map((item) => item.title);
    expect(await feed(org, manager)).toEqual(['Nueva reserva en línea']);
    expect(await feed(org, other)).toEqual([]);
    expect(await feed(otherOrg, manager)).toEqual([]);
  });
});
