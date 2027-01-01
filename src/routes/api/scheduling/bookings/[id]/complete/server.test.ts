/**
 * The complete endpoint (POS path re-exports it): GET is the completion
 * preview, POST the one fenced command. A closed booking answers 409
 * `invalid_transition`; a missing or stale revision answers 409
 * `completion_stale` (the service refuses before any write — see
 * booking-completion.sql.integration.test.ts for the database proof).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  completeBookings: vi.fn(),
  previewCompletion: vi.fn(),
  stockView: true,
}));

class FakeBookingTransitionError extends Error {
  readonly code = 'invalid_transition';
}
class FakeCompletionStaleError extends Error {
  readonly code = 'completion_stale';
}
class FakeVisitRefusedError extends Error {
  constructor(
    readonly bookingId: string,
    override readonly cause: Error & { code: string },
  ) {
    super(cause.message);
  }
}

vi.mock('$server/auth/authorize', () => ({ requireAuth: () => ({ id: 'u1' }) }));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async () => ({ db: {}, tenantId: 'org-1', profileId: 'p1' }),
}));
vi.mock('$server/auth/scheduling-read', () => ({
  requireSchedulingRead: async () => ({ db: {}, tenantId: 'org-1', profileId: 'p1' }),
}));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/rbac.service', () => ({ hasOrgCapability: async () => h.stockView }));
vi.mock('$server/services/scheduling-bookings.service', () => ({
  BookingTransitionError: FakeBookingTransitionError,
}));
vi.mock('$server/services/booking-completion.service', () => ({
  completeBookings: (...a: unknown[]) => h.completeBookings(...a),
  previewCompletion: (...a: unknown[]) => h.previewCompletion(...a),
  CompletionStaleError: FakeCompletionStaleError,
  VisitRefusedError: FakeVisitRefusedError,
}));

const { StockError } = await import('$server/services/stock.service');
const { GET, POST } = await import('./+server');

const event = (method: 'GET' | 'POST', body?: unknown, query = '') =>
  ({
    locals: { user: { id: 'u1' } },
    params: { id: 'b1' },
    url: new URL(`http://x/complete${query}`),
    request: new Request('http://x', {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  h.stockView = true;
  h.completeBookings.mockResolvedValue([{ entry: null, realized: 0, stockWarning: null }]);
});

describe('GET /api/scheduling/bookings/[id]/complete', () => {
  it('returns the preview uncached, with stock rows only for a stock reader', async () => {
    h.previewCompletion.mockResolvedValue({ bookingId: 'b1', completionRevision: 'c1.x' });
    const res = await GET(event('GET'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.previewCompletion).toHaveBeenCalledWith(expect.anything(), 'b1', {
      stockRows: true,
      after: [],
    });
    h.stockView = false;
    await GET(event('GET', undefined, '?after=b2,b3'));
    expect(h.previewCompletion).toHaveBeenLastCalledWith(expect.anything(), 'b1', {
      stockRows: false,
      after: ['b2', 'b3'],
    });
  });

  it('404s a booking outside the org', async () => {
    h.previewCompletion.mockResolvedValue(null);
    await expect(GET(event('GET'))).rejects.toMatchObject({ status: 404 });
  });
});

describe('POST /api/scheduling/bookings/[id]/complete', () => {
  it('passes the confirmed revision and rows to the one command', async () => {
    const lines = [{ itemId: 'i1', qty: 1, qtyConsumption: 1 }];
    const res = await POST(event('POST', { completionRevision: 'c1.x', lines }));
    expect(res.status).toBe(200);
    expect(h.completeBookings).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({ bookingId: 'b1', completionRevision: 'c1.x', lines }),
    ]);
  });

  it('a stale or missing revision answers 409 completion_stale', async () => {
    h.completeBookings.mockRejectedValue(new FakeCompletionStaleError('reload'));
    const res = await POST(event('POST', {}));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'completion_stale', message: 'reload' });
  });

  it('a no-show booking answers 409 invalid_transition', async () => {
    h.completeBookings.mockRejectedValue(
      new FakeBookingTransitionError('booking is no_show; it cannot become completed'),
    );
    const res = await POST(event('POST', { completionRevision: 'c1.x' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'invalid_transition',
      message: 'booking is no_show; it cannot become completed',
    });
  });

  it('an unexpected failure is not reported as success', async () => {
    h.completeBookings.mockRejectedValue(new Error('connection reset'));
    await expect(POST(event('POST', { completionRevision: 'c1.x' }))).rejects.toThrow(
      'connection reset',
    );
  });

  const ids = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];
  const visit = (services: unknown[], id = ids[0]) =>
    POST({ ...(event('POST', { services }) as object), params: { id } } as never);

  it('a visit reaches the command as one call', async () => {
    const res = await visit(ids.map((bookingId) => ({ bookingId, completionRevision: 'c1.x' })));
    expect(res.status).toBe(200);
    expect(h.completeBookings).toHaveBeenCalledOnce();
    expect(h.completeBookings.mock.calls[0]![1]).toEqual(
      ids.map((bookingId) => expect.objectContaining({ bookingId, completionRevision: 'c1.x' })),
    );
  });

  it('refuses a service listed twice, none, or a visit without the booking of the path', async () => {
    const one = { bookingId: ids[0], completionRevision: 'c1.x' };
    await expect(visit([one, one])).rejects.toMatchObject({ status: 400 });
    await expect(visit([])).rejects.toMatchObject({ status: 400 });
    await expect(visit([one], ids[1])).rejects.toMatchObject({ status: 400 });
    expect(h.completeBookings).not.toHaveBeenCalled();
  });

  it('a completed visit names each short service', async () => {
    const short = { code: 'negative_stock', message: 'insufficient stock', detail: { item: 'S' } };
    const ok = { entry: null, realized: 0, stockWarning: null };
    h.completeBookings.mockResolvedValue([ok, { ...ok, stockWarning: short }]);
    const res = await visit(ids.map((bookingId) => ({ bookingId, completionRevision: 'c1.x' })));
    const warning = { ...short, bookingId: ids[1] };
    expect(await res.json()).toMatchObject({
      ok: true,
      stockWarning: warning,
      stockWarnings: [warning],
    });
  });

  it('without stock access a short service says only what was left, never codes, ids or costs', async () => {
    const items = [{ itemName: 'S', unit: 'mL', needed: 3, left: 2, deducted: 2, missing: 1 }];
    const flagged = { code: 'negative_stock', message: 'S: needs 3 mL, 2 mL left', items };
    const draft = {
      code: 'negative_stock',
      message: 'S: needs 3 mL, 2 mL left',
      items,
      draft: true,
      draftEntryId: 'e1',
      detail: { itemId: 'i1', item: 'S', onHand: 2, requested: 3 },
    };
    const done = { entry: { id: 'e9', valuation: 77 }, realized: 1 };
    h.completeBookings.mockResolvedValue([
      { ...done, stockWarning: flagged },
      { ...done, stockWarning: draft },
    ]);
    h.stockView = false;
    const services = ids.map((bookingId) => ({ bookingId, completionRevision: 'c1.x' }));
    const { message } = flagged;
    const seen = [
      { bookingId: ids[0], message, items },
      { bookingId: ids[1], message, items, draft: true },
    ];
    expect(await (await visit(services)).json()).toEqual({
      ok: true,
      stockWarning: seen[0],
      stockWarnings: seen,
    });
    h.stockView = true;
    const full = await (await visit(services)).json();
    expect(full).toMatchObject({ entryId: 'e9', stockWarnings: [flagged, draft] });
  });

  it('a blocked visit names the service, with the stock reason only for a stock reader', async () => {
    h.completeBookings.mockRejectedValue(
      new FakeVisitRefusedError(
        ids[1]!,
        new StockError('the warehouse is archived', 'warehouse_archived'),
      ),
    );
    const services = ids.map((bookingId) => ({ bookingId, completionRevision: 'c1.x' }));
    const refusal = { error: 'completion_blocked', bookingId: ids[1] };
    const shown = await visit(services);
    expect(shown.status).toBe(409);
    expect(await shown.json()).toEqual({
      ...refusal,
      reason: 'warehouse_archived',
      message: 'the warehouse is archived',
    });
    h.stockView = false;
    expect(await (await visit(services)).json()).toEqual(refusal);
  });

  it('a count posted since the dialog opened asks for a reload', async () => {
    h.completeBookings.mockRejectedValue(
      new FakeVisitRefusedError(ids[1]!, new StockError('count changed', 'checkpoint_changed')),
    );
    const res = await visit(ids.map((bookingId) => ({ bookingId, completionRevision: 'c1.x' })));
    expect(await res.json()).toEqual({ error: 'completion_stale', bookingId: ids[1] });
  });
});
