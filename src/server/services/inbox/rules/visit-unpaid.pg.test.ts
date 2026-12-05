import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Runs `visit.unpaid` against a real embedded PostgreSQL (PGlite), so the
 * funded/unfunded decision is proven on real SQL, not on mocks. The fixture
 * tables carry only the columns the rule reads, with production types
 * (`org_id text`, ids `uuid`, `app_notifications.subject_id text`).
 *
 * PGlite has no RLS here, so every case also proves the rule's own `org_id`
 * predicates: another org's rows must never fund or alert.
 */

const client = new PGlite();
let statements = 0;
const orm = drizzle(client, {
  logger: {
    logQuery: () => {
      statements++;
    },
  },
});

// Production's postgres-js driver returns rows from `execute`; PGlite wraps them.
const tx = {
  select: orm.select.bind(orm),
  execute: async (q: Parameters<typeof orm.execute>[0]) => (await orm.execute(q)).rows,
};
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_scope: unknown, fn: (t: unknown) => unknown) => fn(tx),
}));

import { visitUnpaidRule } from './visit-unpaid';

const ORG = 'org-visit-unpaid';
const OTHER_ORG = 'org-other';
const NOW = new Date('2026-12-04T12:00:00Z');
const STALE = new Date('2026-12-04T07:00:00Z'); // 5 h before NOW
const FRESH = new Date('2026-12-04T11:00:00Z'); // 1 h before NOW

const ctx = { db: orm, tenantId: ORG } as never;

beforeAll(async () => {
  await client.exec(`
    create table sched_bookings (
      id uuid primary key, org_id text not null, status text not null,
      metadata jsonb not null default '{}'::jsonb,
      end_time timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table pos_tickets (id uuid primary key, org_id text not null, status text not null);
    create table pos_ticket_lines (
      id uuid primary key default gen_random_uuid(), org_id text not null,
      ticket_id uuid not null, booking_id uuid
    );
    create table pos_package_redemptions (
      id uuid primary key default gen_random_uuid(), org_id text not null,
      booking_id uuid, reversed_at timestamptz
    );
    create table pos_payment_plans (
      id uuid primary key default gen_random_uuid(), org_id text not null,
      booking_id uuid, status text not null
    );
    create table app_notifications (
      id uuid primary key default gen_random_uuid(), org_id text, kind text not null,
      subject_id text, dedupe_key text, resolved_at timestamptz
    );
  `);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`
    truncate sched_bookings, pos_tickets, pos_ticket_lines, pos_package_redemptions,
      pos_payment_plans, app_notifications;
  `);
  statements = 0;
});

let seq = 0;
function uuid(): string {
  seq++;
  return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

async function booking(
  opts: {
    org?: string;
    status?: string;
    updatedAt?: Date;
    groupId?: string;
    groupSeq?: number;
  } = {},
): Promise<string> {
  const id = uuid();
  const metadata: Record<string, unknown> = {};
  if (opts.groupId !== undefined) metadata.groupId = opts.groupId;
  if (opts.groupSeq !== undefined) metadata.groupSeq = opts.groupSeq;
  await client.query(
    `insert into sched_bookings (id, org_id, status, metadata, updated_at) values ($1, $2, $3, $4, $5)`,
    [
      id,
      opts.org ?? ORG,
      opts.status ?? 'completed',
      JSON.stringify(metadata),
      (opts.updatedAt ?? STALE).toISOString(),
    ],
  );
  return id;
}

async function ticketLine(bookingId: string, ticketStatus = 'submitted', org = ORG) {
  const ticketId = uuid();
  await client.query(`insert into pos_tickets (id, org_id, status) values ($1, $2, $3)`, [
    ticketId,
    org,
    ticketStatus,
  ]);
  await client.query(
    `insert into pos_ticket_lines (org_id, ticket_id, booking_id) values ($1, $2, $3)`,
    [org, ticketId, bookingId],
  );
}

async function redemption(bookingId: string, reversed = false) {
  await client.query(
    `insert into pos_package_redemptions (org_id, booking_id, reversed_at) values ($1, $2, $3)`,
    [ORG, bookingId, reversed ? STALE.toISOString() : null],
  );
}

async function plan(bookingId: string, status = 'open') {
  await client.query(
    `insert into pos_payment_plans (org_id, booking_id, status) values ($1, $2, $3)`,
    [ORG, bookingId, status],
  );
}

async function openAlert(subjectId: string | null, org: string | null = ORG, resolved = false) {
  const key = `visit-unpaid:${org}:${subjectId ?? uuid()}`;
  await client.query(
    `insert into app_notifications (org_id, kind, subject_id, dedupe_key, resolved_at)
     values ($1, 'visit.unpaid', $2, $3, $4)`,
    [org, subjectId, key, resolved ? STALE.toISOString() : null],
  );
  return key;
}

async function alertedIds(): Promise<string[]> {
  const { upserts } = await visitUnpaidRule.evaluate(ctx, NOW);
  return upserts.map((u) => u.subjectId as string).sort();
}

describe('visit.unpaid candidates (real SQL)', () => {
  it('alerts an ungrouped stale completed visit with no funding, with the same draft shape', async () => {
    const id = await booking();
    const { upserts } = await visitUnpaidRule.evaluate(ctx, NOW);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      scope: 'role',
      orgId: ORG,
      capability: 'pos:manage',
      kind: 'visit.unpaid',
      severity: 'warning',
      subjectType: 'sched_booking',
      subjectId: id,
      href: `/scheduling/calendar?booking=${id}`,
      dedupeKey: `visit-unpaid:${ORG}:${id}`,
    });
  });

  it('does not alert a visit funded by a non-void ticket line', async () => {
    await ticketLine(await booking());
    expect(await alertedIds()).toEqual([]);
  });

  it('alerts a visit whose only ticket is void', async () => {
    const id = await booking();
    await ticketLine(id, 'void');
    expect(await alertedIds()).toEqual([id]);
  });

  it('does not alert a visit covered by a live package redemption', async () => {
    await redemption(await booking());
    expect(await alertedIds()).toEqual([]);
  });

  it('alerts a visit whose only redemption was reversed', async () => {
    const id = await booking();
    await redemption(id, true);
    expect(await alertedIds()).toEqual([id]);
  });

  it('does not alert a visit funded by an open payment plan', async () => {
    await plan(await booking());
    expect(await alertedIds()).toEqual([]);
  });

  it('alerts a visit whose only payment plan was cancelled', async () => {
    const id = await booking();
    await plan(id, 'cancelled');
    expect(await alertedIds()).toEqual([id]);
  });

  it('does not alert a grouped visit when only its second member is funded', async () => {
    await booking({ groupId: 'g1', groupSeq: 0 });
    const second = await booking({ groupId: 'g1', groupSeq: 1 });
    await ticketLine(second);
    expect(await alertedIds()).toEqual([]);
  });

  it('alerts a grouped visit once, on its anchor, when no member is funded', async () => {
    const anchor = await booking({ groupId: 'g2', groupSeq: 0 });
    await booking({ groupId: 'g2', groupSeq: 1 });
    expect(await alertedIds()).toEqual([anchor]);
  });

  it('treats an empty groupId as ungrouped: another empty-group booking does not fund it', async () => {
    const id = await booking({ groupId: '' });
    await ticketLine(await booking({ groupId: '', updatedAt: FRESH }));
    expect(await alertedIds()).toEqual([id]);
  });

  it('alerts exactly 4 hours after completion, not at 3 h 59', async () => {
    const at4h = await booking({ updatedAt: new Date(NOW.getTime() - 4 * 3600_000) });
    await booking({ updatedAt: new Date(NOW.getTime() - (4 * 60 - 1) * 60_000) });
    expect(await alertedIds()).toEqual([at4h]);
  });

  it('ignores another org: its visits never alert and its ticket lines never fund', async () => {
    await booking({ org: OTHER_ORG });
    const id = await booking();
    await ticketLine(id, 'submitted', OTHER_ORG);
    expect(await alertedIds()).toEqual([id]);
  });
});

describe('visit.unpaid resolve pass (real SQL)', () => {
  async function resolved(): Promise<string[]> {
    const { resolve } = await visitUnpaidRule.evaluate(ctx, NOW);
    return [...resolve].sort();
  }

  it('keeps open an alert whose visit was edited less than 4 hours ago and is still unpaid', async () => {
    const id = await booking({ updatedAt: FRESH });
    await openAlert(id);
    expect(await resolved()).toEqual([]);
  });

  it('resolves an alert whose visit was edited less than 4 hours ago and is now funded', async () => {
    const id = await booking({ updatedAt: FRESH });
    await ticketLine(id);
    const key = await openAlert(id);
    expect(await resolved()).toEqual([key]);
  });

  it('resolves an alert whose grouped visit got a funded second member', async () => {
    const anchor = await booking({ groupId: 'g3', groupSeq: 0 });
    const second = await booking({ groupId: 'g3', groupSeq: 1 });
    await plan(second);
    const key = await openAlert(anchor);
    expect(await resolved()).toEqual([key]);
  });

  it('resolves an alert whose booking was deleted or is no longer completed', async () => {
    const gone = await openAlert(uuid());
    const cancelled = await openAlert(await booking({ status: 'cancelled' }));
    const noSubject = await openAlert(null);
    expect(await resolved()).toEqual([gone, cancelled, noSubject].sort());
  });

  it('ignores already-resolved alerts and other orgs’ alerts', async () => {
    const funded = await booking();
    await ticketLine(funded);
    await openAlert(funded, ORG, true);
    await openAlert(await booking({ org: OTHER_ORG, status: 'cancelled' }), OTHER_ORG);
    expect(await resolved()).toEqual([]);
  });
});

describe('visit.unpaid statement count', () => {
  it('issues at most 2 statements per org however many visits and open alerts it checks', async () => {
    for (let i = 0; i < 5; i++) {
      const unpaid = await booking();
      await openAlert(unpaid);
      const funded = await booking({ groupId: `gc${i}`, groupSeq: 0 });
      await booking({ groupId: `gc${i}`, groupSeq: 1 });
      await ticketLine(funded);
      await openAlert(funded);
    }
    statements = 0;
    const { upserts, resolve } = await visitUnpaidRule.evaluate(ctx, NOW);
    expect(upserts).toHaveLength(5);
    expect(resolve).toHaveLength(5);
    expect(statements).toBeLessThanOrEqual(2);
  });
});
