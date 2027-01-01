import '$server/test-utils/stock-work-unit-boundary';
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  schedBookingStatusLog,
  schedBookings,
  schedClosures,
  schedEventTypes,
  schedResources,
} from '$server/db/pg-scheduling-schema';
import { posPackageRedemptions, posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { finInvoices } from '$server/db/pg-finance-schema';
import type { CoreCtx } from '$server/auth/core-ctx';

const effects = vi.hoisted(() => ({
  release: vi.fn(),
  realize: vi.fn(),
  audit: vi.fn(),
  plan: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('$server/db/with-org-core', () => ({
  // Real PostgreSQL transaction/rollback; role/RLS has its own native fixture.
  withOrgCore: (ctx: CoreCtx, fn: Parameters<CoreCtx['db']['transaction']>[0]) =>
    ctx.db.transaction(fn),
}));
vi.mock('./scheduling-slots.service', () => ({ serviceRulesOf: () => undefined }));
vi.mock('$server/events/emit', () => ({ emitHubEvent: async () => {} }));
vi.mock('./stock-accruals.service', () => ({
  planBookingAccrualSnapshotInTx: async () => [],
  accrueConsumption: vi.fn(),
  planBookingReservationInTx: effects.plan,
  replaceOpenBookingReservationInTx: effects.replace,
  releaseAccruals: effects.release,
  realizeAccruals: effects.realize,
}));
vi.mock('./modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('./activity.service', () => ({ recordAuditInTx: effects.audit }));
vi.mock('$server/auth/authorize', () => ({ requireAuth: () => ({ id: 'fixture-actor' }) }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ctx }));
import { PATCH } from '../../routes/api/scheduling/bookings/[id]/+server';
import { patchBooking, updateBooking } from './scheduling-bookings.service';

const client = new PGlite();
const db = drizzle(client);
const ctx = { db: db as unknown as CoreCtx['db'], tenantId: 'fixture-org' };
const id = '10000000-0000-4000-8000-000000000001';
const resource = '20000000-0000-4000-8000-000000000001';
const replacement = '20000000-0000-4000-8000-000000000002';
const eventType = '30000000-0000-4000-8000-000000000001';
const missing = '40000000-0000-4000-8000-000000000001';
const start = new Date('2026-09-12T14:00:00Z');
const end = new Date('2026-09-12T15:00:00Z');
beforeAll(async () => {
  for (const table of [
    schedBookings,
    schedClosures,
    schedBookingStatusLog,
    schedEventTypes,
    schedResources,
    finInvoices,
    posPackageRedemptions,
    posTickets,
    posTicketLines,
  ]) {
    const config = getTableConfig(table);
    await client.exec(
      `CREATE TABLE "${config.name}" (${config.columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(',')})`,
    );
  }
});
afterAll(() => client.close());
beforeEach(async () => {
  vi.clearAllMocks();
  effects.audit.mockResolvedValue(undefined);
  effects.release.mockResolvedValue(0);
  effects.plan.mockResolvedValue([]);
  effects.replace.mockResolvedValue(undefined);
  await client.exec(
    'TRUNCATE sched_bookings, sched_booking_status_log, sched_resources, sched_event_types, fin_invoices, pos_package_redemptions, pos_tickets, pos_ticket_lines',
  );
  await client.query(
    'INSERT INTO sched_bookings (id,org_id,uid,event_type_id,resource_id,start_time,end_time,status,title,metadata) VALUES ($1::uuid,$2,($1::uuid)::text,$3,$4,$5,$6,$7,$8,$9)',
    [id, ctx.tenantId, eventType, resource, start, end, 'accepted', 'Original', '{}'],
  );
  await client.query(
    'INSERT INTO sched_resources (id,org_id,active) VALUES ($1,$2,true),($3,$2,true)',
    [resource, ctx.tenantId, replacement],
  );
  await client.query(
    'INSERT INTO sched_event_types (id,org_id,before_buffer,after_buffer,active) VALUES ($1,$2,0,0,true)',
    [eventType, ctx.tenantId],
  );
});
async function row() {
  return (
    await client.query<{ resource_id: string; status: string; title: string; start_time: string }>(
      'SELECT resource_id,status,title,start_time::text FROM sched_bookings WHERE id=$1',
      [id],
    )
  ).rows[0];
}
describe('atomic booking changes', () => {
  it('refuses a completed booking service change through ordinary PATCH without writing', async () => {
    await client.query("update sched_bookings set status = 'completed' where id = $1", [id]);
    await client.query('insert into sched_event_types (id,org_id) values ($1,$2)', [
      missing,
      ctx.tenantId,
    ]);
    const before = await row();
    await expect(
      patchBooking(ctx, id, { eventTypeId: missing, title: 'Changed' }),
    ).rejects.toMatchObject({ code: 'use_service_correction' });
    expect(await row()).toEqual(before);
    expect(effects.replace).not.toHaveBeenCalled();
  });

  it('rejects a compound PATCH without realizing stock or changing the booking', async () => {
    const before = await row();
    const request = new Request('https://fixture.invalid/api/scheduling/bookings/' + id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        start: '2026-09-12T16:00:00Z',
        end: '2026-09-12T17:00:00Z',
        status: 'completed',
        invoiceId: missing,
      }),
    });
    await expect(PATCH({ locals: {}, params: { id }, request } as never)).rejects.toMatchObject({
      status: 400,
    });
    expect(await row()).toEqual(before);
    expect(effects.realize).not.toHaveBeenCalled();
    expect(effects.release).not.toHaveBeenCalled();
  });
  it('rolls back reschedule and status when an invoice reference is rejected', async () => {
    const before = await row();
    await expect(
      patchBooking(ctx, id, {
        start: new Date('2026-09-12T16:00:00Z'),
        end: new Date('2026-09-12T17:00:00Z'),
        status: 'cancelled',
        invoiceId: missing,
      }),
    ).rejects.toThrow('invalid invoiceId');
    expect(await row()).toEqual(before);
    expect(effects.release).not.toHaveBeenCalled();
  });
  it('rolls back reassignment when the replacement service is invalid', async () => {
    const before = await row();
    await expect(
      updateBooking(ctx, id, { resourceId: replacement, eventTypeId: missing }),
    ).rejects.toThrow('invalid eventTypeId');
    expect(await row()).toEqual(before);
  });
  it('rolls back all edits when audit persistence fails', async () => {
    effects.audit.mockRejectedValueOnce(new Error('audit unavailable'));
    const before = await row();
    await expect(
      patchBooking(ctx, id, { resourceId: replacement, title: 'New title', status: 'cancelled' }),
    ).rejects.toThrow('audit unavailable');
    expect(await row()).toEqual(before);
    expect(effects.release).not.toHaveBeenCalled();
  });
  it('commits all fields before releasing stock accruals', async () => {
    effects.release.mockImplementationOnce(async () => {
      expect(await row()).toMatchObject({
        resource_id: replacement,
        title: 'New title',
        status: 'cancelled',
      });
      return 0;
    });
    const result = await patchBooking(ctx, id, {
      resourceId: replacement,
      title: 'New title',
      status: 'cancelled',
    });
    expect(result.status).toBe('cancelled');
    expect(effects.release).toHaveBeenCalledOnce();
  });
  it('keeps POS-owned stock marks through a move and refuses an ordinary service edit', async () => {
    const mark = {
      ticketId: missing,
      humanId: 'POS-2026-00001',
      lineId: missing,
      at: start.toISOString(),
    };
    await client.query('UPDATE sched_bookings SET metadata = $2 WHERE id = $1', [
      id,
      JSON.stringify({ issuedAtSale: mark, issuedTwice: mark }),
    ]);
    await client.query(
      'INSERT INTO sched_event_types (id,org_id,before_buffer,after_buffer,active) VALUES ($1,$2,0,0,true)',
      [missing, ctx.tenantId],
    );
    const later = new Date('2026-09-12T16:00:00Z');
    const moved = await patchBooking(ctx, id, {
      start: later,
      end: new Date('2026-09-12T17:00:00Z'),
    });
    expect(moved.startTime).toEqual(later);
    await expect(
      updateBooking(ctx, id, {
        eventTypeId: missing,
        metadata: { note: 'Service updated', issuedAtSale: null, issuedTwice: null },
      }),
    ).rejects.toMatchObject({ code: 'use_service_correction' });
    const edited = await updateBooking(ctx, id, {
      metadata: { note: 'Metadata updated', issuedAtSale: null, issuedTwice: null },
    });
    expect(edited.eventTypeId).toBe(eventType);
    expect(edited.metadata).toEqual({
      issuedAtSale: mark,
      issuedTwice: mark,
      note: 'Metadata updated',
    });
  });
  // Spec 116 slice 5 (FR-009, FR-011, FR-012) on real SQL.
  it('a cancel frees the paid service line of a live ticket only; product and void-ticket lines keep the link', async () => {
    const live = '50000000-0000-4000-8000-000000000001';
    const dead = '50000000-0000-4000-8000-000000000002';
    await client.query(
      `INSERT INTO pos_tickets (id,org_id,status) VALUES ($1,$3,'submitted'),($2,$3,'void')`,
      [live, dead, ctx.tenantId],
    );
    await client.query(
      `INSERT INTO pos_ticket_lines (id,org_id,ticket_id,kind,booking_id) VALUES
        ('60000000-0000-4000-8000-000000000001',$1,$2,'service',$4),
        ('60000000-0000-4000-8000-000000000002',$1,$2,'product',$4),
        ('60000000-0000-4000-8000-000000000003',$1,$3,'service',$4)`,
      [ctx.tenantId, live, dead, id],
    );
    await patchBooking(ctx, id, { status: 'cancelled' });
    const lines = await client.query<{ id: string; booking_id: string | null }>(
      'SELECT id::text, booking_id::text FROM pos_ticket_lines ORDER BY id',
    );
    expect(lines.rows.map((l) => l.booking_id)).toEqual([null, id, id]);
  });
  it('a closed booking refuses any other status: nothing written, no log row', async () => {
    await patchBooking(ctx, id, { status: 'no_show' });
    const before = await row();
    await expect(patchBooking(ctx, id, { status: 'accepted', title: 'New' })).rejects.toMatchObject(
      {
        code: 'invalid_transition',
      },
    );
    expect(await row()).toEqual(before);
    const log = await client.query('SELECT to_status FROM sched_booking_status_log');
    expect(log.rows).toEqual([{ to_status: 'no_show' }]);
  });
});
