import '$server/test-utils/stock-work-unit-boundary';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { markPastBookingsToClose } from './scheduling-bookings.service';
import { schedulingSummary } from './scheduling-analytics.service';

const pg = new PGlite();
const dialect = new PgDialect();
// Adapt only the result envelope. The shipped org scoping, lock/write and
// insert SQL run in the embedded PG transaction without a local Hub stack.
const db = {
  transaction<T>(f: (tx: { execute: (statement: SQL) => Promise<unknown[]> }) => Promise<T>) {
    return pg.transaction((tx) =>
      f({
        execute: async (statement) => {
          const { sql, params } = dialect.sqlToQuery(statement);
          return (await tx.query(sql, params)).rows;
        },
      }),
    );
  },
};
const ctx = { db: db as unknown as CoreCtx['db'], tenantId: 'one' };
const cutoff = new Date('2026-11-15T05:00:00Z');

beforeAll(async () => {
  await pg.exec(`
    create role app_ledger;
    create table sched_bookings (
      id text primary key, org_id text not null, status text not null,
      start_time timestamptz not null, updated_at timestamptz, unrelated text not null default 'kept'
    );
    create table sched_booking_status_log (
      org_id text not null, booking_id text not null, from_status text not null,
      to_status text not null, reason text not null, changed_by uuid,
      id uuid not null default gen_random_uuid(), changed_at timestamptz not null default now()
    );
    create table sched_resources (org_id text, active boolean);
    create table sched_event_types (org_id text, active boolean);
    alter table sched_bookings enable row level security;
    alter table sched_booking_status_log enable row level security;
    create policy scoped_bookings on sched_bookings
      using (org_id = current_setting('app.current_org_id', true));
    create policy scoped_log on sched_booking_status_log
      using (org_id = current_setting('app.current_org_id', true));
    grant select, update on sched_bookings to app_ledger;
    grant select, insert on sched_booking_status_log to app_ledger;
    grant select on sched_resources, sched_event_types to app_ledger;
    insert into sched_bookings (id, org_id, status, start_time) values
      ('accepted', 'one', 'accepted', '2026-11-15T04:59:59.999Z'),
      ('pending', 'one', 'pending', '2026-11-14T18:00:00Z'),
      ('at-midnight', 'one', 'accepted', '2026-11-15T05:00:00Z'),
      ('completed', 'one', 'completed', '2026-11-14T18:00:00Z'),
      ('cancelled', 'one', 'cancelled', '2026-11-14T18:00:00Z'),
      ('legacy-no-show', 'one', 'no_show', '2026-11-14T18:00:00Z'),
      ('different-org', 'two', 'accepted', '2026-11-14T18:00:00Z');
  `);
});
afterAll(() => pg.close());

describe('clock-owned booking status transition (embedded PostgreSQL)', () => {
  it('is atomic, tenant-scoped, preserves history, and logs only changed rows on retries', async () => {
    const before = await schedulingSummary(ctx, new Date('2026-11-14T05:00:00Z'), cutoff);
    expect(before.bookedThisRange).toBe(2);
    await pg.exec('alter table sched_booking_status_log add check (false)');
    await expect(markPastBookingsToClose(ctx, cutoff)).rejects.toThrow();
    expect(
      (await pg.query("select id from sched_bookings where status = 'to_close'")).rows,
    ).toEqual([]);
    await pg.exec(
      'alter table sched_booking_status_log drop constraint sched_booking_status_log_check',
    );

    await expect(markPastBookingsToClose(ctx, cutoff)).resolves.toBe(2);
    await expect(markPastBookingsToClose(ctx, cutoff)).resolves.toBe(0);
    expect(
      (
        await pg.query(
          'select booking_id, from_status, to_status, reason, changed_by from sched_booking_status_log order by booking_id',
        )
      ).rows,
    ).toEqual([
      {
        booking_id: 'accepted',
        from_status: 'accepted',
        to_status: 'to_close',
        reason: 'clock_local_midnight',
        changed_by: null,
      },
      {
        booking_id: 'pending',
        from_status: 'pending',
        to_status: 'to_close',
        reason: 'clock_local_midnight',
        changed_by: null,
      },
    ]);
    expect((await pg.query('select id, status from sched_bookings order by id')).rows).toEqual([
      { id: 'accepted', status: 'to_close' },
      { id: 'at-midnight', status: 'accepted' },
      { id: 'cancelled', status: 'cancelled' },
      { id: 'completed', status: 'completed' },
      { id: 'different-org', status: 'accepted' },
      { id: 'legacy-no-show', status: 'no_show' },
      { id: 'pending', status: 'to_close' },
    ]);
    expect(
      (await pg.query("select id from sched_bookings where unrelated <> 'kept'")).rows,
    ).toEqual([]);
    const after = await schedulingSummary(ctx, new Date('2026-11-14T05:00:00Z'), cutoff);
    expect(after.bookedThisRange).toBe(before.bookedThisRange);
  });
});
