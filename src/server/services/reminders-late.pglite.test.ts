// Spec 139 §6: the first tick after a long pause sends only what is on time; every late stage is
// recorded `skipped` / `late` and is never sent on a later tick. The REAL `processOrgReminders`
// runs against PGlite with the production claim key and transition trigger; the gateway is mocked.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';

const h = vi.hoisted(() => ({
  db: null as unknown as { transaction: (fn: (tx: unknown) => unknown) => Promise<unknown> },
  send: vi.fn(),
  testPhones: null as string[] | null,
}));

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_ctx: unknown, fn: (tx: unknown) => unknown) =>
    h.db.transaction(async (tx: unknown) =>
      fn(
        new Proxy(tx as Record<string | symbol, unknown>, {
          get(t, p) {
            if (p === 'execute')
              return async (q: unknown) =>
                (
                  (await (t.execute as (q: unknown) => Promise<{ rows: unknown[] }>)(q)) as {
                    rows: unknown[];
                  }
                ).rows;
            const v = t[p];
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        }),
      ),
    ),
}));
vi.mock('./reminder-config.service', async (orig) => ({
  ...(await orig<object>()),
  getReminderConfig: async () => ({
    orgId: 'org-1',
    enabled: true,
    stages: [
      { key: 'confirmation', recipients: 'client' },
      { key: '24h', minutesBefore: 1440, recipients: 'client' },
      { key: '2h', minutesBefore: 120, recipients: 'client' },
    ],
    channels: [{ channel: 'whatsapp', accountId: '51900000833' }],
    channel: 'whatsapp',
    accountId: null,
    personalize: false,
    inferConfirmation: false,
    testPhones: h.testPhones,
    locale: 'es',
    fromName: 'FACES',
    negationWaitHours: 24,
    updatedAt: new Date(),
  }),
}));
vi.mock('./entitlements.service', () => ({ orgAllows: async () => false }));
vi.mock('$lib/server/gateway-rpc', async () => {
  const { reminderGatewayFixture } = await import('$server/test-utils/reminder-gateway');
  return {
    resolveOrgGatewayRpc: (orgId: string) => reminderGatewayFixture(orgId, '51900000833', h.send),
  };
});
vi.mock('./messages.service', () => ({ insertMessages: async () => {} }));

import { processOrgReminders } from './reminders.service';

const pg = new PGlite();
const ORG = 'org-1';
const ctx = { db: {} as never, tenantId: ORG };
const ET = '00000000-0000-4000-8000-0000000000e1';
const RES = '00000000-0000-4000-8000-0000000000a1';
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

// The production trigger (supabase/migrations/20261003140000_notification_legacy_reconciliation.sql):
// a claim is inserted `sending`, then moves once to sent / failed / skipped.
const TRIGGER = `
  create function enforce_sched_reminder_transition() returns trigger language plpgsql as $$
  begin
    if tg_op = 'INSERT' then
      if new.status <> 'sending' then raise exception 'sched_reminder_transition_rejected'; end if;
      return new;
    end if;
    if old.status <> 'sending' or new.status not in ('sent', 'failed', 'skipped') then
      raise exception 'sched_reminder_transition_rejected';
    end if;
    return new;
  end $$;
  create trigger sched_reminders_legal_transition before insert or update on sched_reminders
    for each row execute function enforce_sched_reminder_transition();`;

beforeAll(async () => {
  await pg.exec(`
    create table sched_bookings (id uuid primary key, org_id text, status text, start_time timestamptz,
      created_at timestamptz, attendee_name text, attendee_phone text, attendee_email text,
      crm_contact_id uuid, event_type_id uuid, resource_id uuid);
    create table sched_event_types (id uuid, org_id text, title text);
    create table sched_resources (id uuid, org_id text, name text, email text, timezone text);
    create table crm_contacts (id uuid, custom_fields jsonb default '{}');
    create table sched_reminders (id uuid primary key default gen_random_uuid(), org_id text not null,
      booking_id uuid not null, stage text not null, channel text not null,
      recipient_role text not null default 'client', recipient text, content text, status text not null,
      message_id text, account_id text, error text, sent_at timestamptz,
      created_at timestamptz not null default now());
    create unique index sched_reminders_booking_stage_chan_uniq
      on sched_reminders (org_id, booking_id, stage, channel, recipient_role);
    ${TRIGGER}
  `);
  h.db = drizzle(pg) as never;
});
afterAll(() => pg.close());

const at = (ms: number) => new Date(Date.now() + ms).toISOString();

/** Five bookings as the clinic would have them after a pause of about ten days. */
async function seed() {
  await pg.exec('truncate sched_bookings, sched_event_types, sched_resources, sched_reminders');
  await pg.query(`insert into sched_event_types values ($1,$2,'Botox')`, [ET, ORG]);
  await pg.query(`insert into sched_resources values ($1,$2,'Dra. Renzo',null,'America/Lima')`, [
    RES,
    ORG,
  ]);
  const rows: Array<[number, number, number]> = [
    // [booking, created (ms from now), start (ms from now)]
    [1, -7 * D, 7 * H], // made last week, today in 7 h: confirmation + 24h late, 2h later on time
    [2, -10 * MIN, 50 * H], // made 10 min ago, in two days: confirmation on time
    [3, -10 * D, 22 * H], // 24h window opened 2 h ago: on time; confirmation late
    [4, -3 * D, 100 * MIN], // confirmation + 24h late; 2h opened 20 min ago: on time
    [5, -20 * D, 30 * D], // confirmation late; nothing else due
  ];
  for (const [n, created, start] of rows)
    await pg.query(
      `insert into sched_bookings values ($1,$2,'accepted',$3,$4,'Ana',$5,null,null,$6,$7)`,
      [id(n), ORG, at(start), at(created), `+5199900000${n}`, ET, RES],
    );
}

const sentStages = () =>
  h.send.mock.calls.map((c) => {
    const p = c[1] as { to: string; idempotencyKey: string };
    return `${p.to.slice(-1)}:${p.idempotencyKey.split('-').slice(-3, -2)[0]}`;
  });

beforeEach(async () => {
  h.testPhones = null;
  await seed();
  h.send.mockReset();
  h.send.mockResolvedValue({ messageId: 'm' });
});

describe('first tick after a long pause', () => {
  async function seedPageBoundary() {
    await pg.exec('truncate sched_bookings, sched_reminders');
    const now = new Date();
    await pg.query(
      `insert into sched_bookings
       select ('00000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,
         $1,'accepted',$2::timestamptz + interval '40 days' + n * interval '1 minute',
         $2::timestamptz - interval '10 minutes','Fixture','+15555550100',null,null,$3,$4
       from generate_series(1,201) n order by n desc`,
      [ORG, now.toISOString(), ET, RES],
    );
    return now;
  }

  it('continues across equal-timestamp pages in booking-id order without duplicating sends', async () => {
    const now = await seedPageBoundary();
    await pg.query("update sched_bookings set start_time = $1::timestamptz + interval '40 days'", [
      now.toISOString(),
    ]);
    expect(await processOrgReminders(ctx, now, 200)).toEqual({ sent: 200, failed: 0, skipped: 0 });
    expect(h.send.mock.calls[0][1].idempotencyKey).toContain('000000000001-confirmation');
    expect(h.send.mock.calls[199][1].idempotencyKey).toContain('000000000200-confirmation');
    expect(await processOrgReminders(ctx, now, 200)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(h.send.mock.calls[200][1].idempotencyKey).toContain('000000000201-confirmation');
    expect(await processOrgReminders(ctx, now, 200)).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(h.send).toHaveBeenCalledTimes(201);
  });

  it('reaches booking 201 after 200 confirmations are handled, retaining dates and deduplication', async () => {
    const now = await seedPageBoundary();
    await pg.query(
      `insert into sched_reminders (org_id,booking_id,stage,channel,recipient_role,status)
       select org_id,id,'confirmation','whatsapp','client','sending'
       from sched_bookings order by start_time,id limit 200`,
    );
    await pg.exec("update sched_reminders set status='sent'");
    expect(await processOrgReminders(ctx, now)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.send.mock.calls[0][1].idempotencyKey).toContain('000000000201-confirmation');
    expect(await processOrgReminders(ctx, now)).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(h.send).toHaveBeenCalledOnce();
    const counts = await pg.query<{ total: number; starts: number }>(
      'select count(*)::int total,count(distinct start_time)::int starts from sched_bookings',
    );
    expect(counts.rows).toEqual([{ total: 201, starts: 201 }]);
  });

  it('continues past 200 future stage windows that have not opened', async () => {
    const now = await seedPageBoundary();
    await pg.exec(
      "update sched_bookings set created_at=start_time where right(id::text,3) <> '201'",
    );
    expect(await processOrgReminders(ctx, now)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(h.send.mock.calls[0][1].idempotencyKey).toContain('000000000201-confirmation');
  });

  it('continues past 200 recipients excluded by test mode without claiming their stages', async () => {
    const now = await seedPageBoundary();
    h.testPhones = ['15555550199'];
    await pg.exec(
      "update sched_bookings set attendee_phone='+15555550199' where right(id::text,3)='201'",
    );
    expect(await processOrgReminders(ctx, now)).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(h.send).toHaveBeenCalledOnce();
    const { rows } = await pg.query<{ count: number }>(
      'select count(*)::int count from sched_reminders',
    );
    expect(rows).toEqual([{ count: 1 }]);
  });

  it('sends only the on-time stages and records every late one as skipped', async () => {
    const r = await processOrgReminders(ctx, new Date());
    expect(r).toEqual({ sent: 3, failed: 0, skipped: 6 });
    expect(sentStages().sort()).toEqual(['2:confirmation', '3:24h', '4:2h']);

    const { rows } = await pg.query<{ b: string; stage: string; status: string; error: string }>(
      `select right(booking_id::text, 1) as b, stage, status, error from sched_reminders
       where status = 'skipped' order by 1, 2`,
    );
    expect(rows.map((x) => `${x.b}:${x.stage}:${x.error}`)).toEqual([
      '1:24h:late',
      '1:confirmation:late',
      '3:confirmation:late',
      '4:24h:late',
      '4:confirmation:late',
      '5:confirmation:late',
    ]);
  });

  it('the 24h reminder for an appointment fewer than 24 h away names the right day', async () => {
    await processOrgReminders(ctx, new Date());
    const text = (
      h.send.mock.calls.find((c) => String(c[1].idempotencyKey).includes('-24h-'))?.[1] as {
        text: string;
      }
    ).text;
    expect(text).toMatch(/para (hoy|mañana), /);
  });

  it('a later tick never sends a skipped stage; only what has newly come due', async () => {
    await processOrgReminders(ctx, new Date());
    h.send.mockClear();
    // 5 h 10 min later: booking 1's 2h window opened 10 min ago (on time). Its late confirmation
    // and 24h stay skipped; booking 4 has started.
    const r = await processOrgReminders(ctx, new Date(Date.now() + 5 * H + 10 * MIN));
    expect(sentStages()).toEqual(['1:2h']);
    expect(r).toEqual({ sent: 1, failed: 0, skipped: 0 });
    const { rows } = await pg.query<{ n: number }>(
      `select count(*)::int as n from sched_reminders where status = 'skipped' and sent_at is not null`,
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('late skips do not use the send budget', async () => {
    // Cap 1: the soonest booking (4) records its two late stages AND still sends its on-time 2h.
    const r = await processOrgReminders(ctx, new Date(), 1);
    expect(sentStages()).toEqual(['4:2h']);
    expect(r).toEqual({ sent: 1, failed: 0, skipped: 2 });
  });
});
