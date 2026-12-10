/**
 * The complete endpoint (POS path re-exports it): GET is the completion
 * preview, POST the one fenced command. A closed booking answers 409
 * `invalid_transition`; a missing or stale revision answers 409
 * `completion_stale` (the service refuses before any write — see
 * booking-completion.sql.integration.test.ts for the database proof).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  completeBooking: vi.fn(),
  previewCompletion: vi.fn(),
  stockView: true,
}));

class FakeBookingTransitionError extends Error {
  readonly code = 'invalid_transition';
}
class FakeCompletionStaleError extends Error {
  readonly code = 'completion_stale';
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
  completeBooking: (...a: unknown[]) => h.completeBooking(...a),
  previewCompletion: (...a: unknown[]) => h.previewCompletion(...a),
  CompletionStaleError: FakeCompletionStaleError,
}));

const { GET, POST } = await import('./+server');

const event = (method: 'GET' | 'POST', body?: unknown) =>
  ({
    locals: { user: { id: 'u1' } },
    params: { id: 'b1' },
    request: new Request('http://x', {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  h.stockView = true;
  h.completeBooking.mockResolvedValue({ entry: null, realized: 0, stockWarning: null });
});

describe('GET /api/scheduling/bookings/[id]/complete', () => {
  it('returns the preview uncached, with stock rows only for a stock reader', async () => {
    h.previewCompletion.mockResolvedValue({ bookingId: 'b1', completionRevision: 'c1.x' });
    const res = await GET(event('GET'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.previewCompletion).toHaveBeenCalledWith(expect.anything(), 'b1', { stockRows: true });
    h.stockView = false;
    await GET(event('GET'));
    expect(h.previewCompletion).toHaveBeenLastCalledWith(expect.anything(), 'b1', {
      stockRows: false,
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
    expect(h.completeBooking).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bookingId: 'b1', completionRevision: 'c1.x', lines }),
    );
  });

  it('a stale or missing revision answers 409 completion_stale', async () => {
    h.completeBooking.mockRejectedValue(new FakeCompletionStaleError('reload'));
    const res = await POST(event('POST', {}));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'completion_stale', message: 'reload' });
  });

  it('a no-show booking answers 409 invalid_transition', async () => {
    h.completeBooking.mockRejectedValue(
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
    h.completeBooking.mockRejectedValue(new Error('connection reset'));
    await expect(POST(event('POST', { completionRevision: 'c1.x' }))).rejects.toThrow(
      'connection reset',
    );
  });
});
