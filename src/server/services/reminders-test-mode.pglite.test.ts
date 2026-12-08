// Spec 139 §7: with a test list, the REAL `processOrgReminders` sends only to listed phones, writes no
// row for anyone else, and those bookings get their stages once the list is cleared. PGlite carries the
// production claim key and transition trigger; the gateway is mocked.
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
    locale: 'es',
    fromName: 'FACES',
    negationWaitHours: 24,
    testPhones: h.testPhones,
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

async function seed() {
  await pg.exec('truncate sched_bookings, sched_event_types, sched_resources, sched_reminders');
  await pg.query(`insert into sched_event_types values ($1,$2,'Botox')`, [ET, ORG]);
  await pg.query(`insert into sched_resources values ($1,$2,'Dra. Renzo',null,'America/Lima')`, [
    RES,
    ORG,
  ]);
  // Both booked 10 min ago for the day after tomorrow: the confirmation is on time for each.
  for (const n of [1, 2])
    await pg.query(
      `insert into sched_bookings values ($1,$2,'accepted',$3,$4,'Ana',$5,null,null,$6,$7)`,
      [id(n), ORG, at(50 * H), at(-10 * MIN), `+5199900000${n}`, ET, RES],
    );
}

const sentTo = () => h.send.mock.calls.map((c) => (c[1] as { to: string }).to);
const rowsFor = async (n: number) =>
  (
    await pg.query<{ stage: string; status: string }>(
      `select stage, status from sched_reminders where booking_id = $1`,
      [id(n)],
    )
  ).rows;

beforeEach(async () => {
  await seed();
  h.send.mockReset();
  h.send.mockResolvedValue({ messageId: 'm' });
  h.testPhones = null;
});

describe('test mode: only listed phones (spec 139 §7)', () => {
  it('a listed phone gets the send; an unlisted one gets nothing, no row, and its stage after the list is cleared', async () => {
    h.testPhones = ['51999000001'];
    const r = await processOrgReminders(ctx, new Date());
    expect(sentTo()).toEqual(['+51999000001']);
    expect(r).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(await rowsFor(2)).toEqual([]);

    // A later tick in test mode still writes nothing for the unlisted booking.
    h.send.mockClear();
    await processOrgReminders(ctx, new Date(Date.now() + MIN));
    expect(h.send).not.toHaveBeenCalled();
    expect(await rowsFor(2)).toEqual([]);

    // List cleared: the unlisted booking gets its confirmation, the listed one is not sent twice.
    h.testPhones = null;
    const after = await processOrgReminders(ctx, new Date(Date.now() + 2 * MIN));
    expect(sentTo()).toEqual(['+51999000002']);
    expect(after).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(await rowsFor(2)).toEqual([{ stage: 'confirmation', status: 'sent' }]);
  });

  it('unlisted recipients do not use the send budget', async () => {
    h.testPhones = ['51999000002'];
    await processOrgReminders(ctx, new Date(), 1);
    expect(sentTo()).toEqual(['+51999000002']);
  });

  it('the list changed during the tick: the gate refuses, the stage is skipped as test_mode, never failed', async () => {
    // The tick's config read says "no list"; the gate's own read (second call) sees the new list.
    let reads = 0;
    const real = h.testPhones;
    Object.defineProperty(h, 'testPhones', {
      configurable: true,
      get: () => (++reads > 1 ? ['51900000000'] : real),
    });
    try {
      const r = await processOrgReminders(ctx, new Date(), 1);
      expect(h.send).not.toHaveBeenCalled();
      expect(r).toEqual({ sent: 0, failed: 0, skipped: 1 });
      const { rows } = await pg.query<{ status: string; error: string }>(
        `select status, error from sched_reminders`,
      );
      expect(rows).toEqual([{ status: 'skipped', error: 'test_mode' }]);
    } finally {
      Object.defineProperty(h, 'testPhones', { configurable: true, writable: true, value: null });
    }
  });
});
