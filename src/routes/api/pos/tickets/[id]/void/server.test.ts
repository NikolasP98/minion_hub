import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import { PosError } from '$server/services/pos/errors';

const mocks = vi.hoisted(() => ({
  voidTicket: vi.fn(),
  capability: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: () => Promise.resolve({ db: {}, tenantId: 'org-1', profileId: 'me' }),
}));
vi.mock('$server/services/modules.service', () => ({
  isModuleEnabled: () => Promise.resolve(true),
}));
vi.mock('$server/services/rbac.service', () => ({
  requireOrgCapability: (...args: unknown[]) => mocks.capability(...args),
}));
vi.mock('$server/services/pos.service', () => ({
  voidTicket: (...args: unknown[]) => mocks.voidTicket(...args),
}));
import { POST } from './+server';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.voidTicket.mockResolvedValue({ id: 't1', status: 'void' });
});

const SEEN = '0123456789abcdef'.repeat(4);
function post(body: object) {
  return {
    locals: {},
    params: { id: 't1' },
    request: new Request('http://localhost/api/pos/tickets/t1/void', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paymentsRevision: SEEN, ...body }),
    }),
  } as unknown as Parameters<typeof POST>[0];
}

describe('POST /api/pos/tickets/:id/void', () => {
  it('passes the refund choice through to voidTicket', async () => {
    const res = await POST(post({ refund: 'credit' }));
    expect(res.status).toBe(200);
    expect(mocks.voidTicket.mock.calls[0]!.slice(1)).toEqual([
      't1',
      { id: 'me', name: null },
      { refund: 'credit', paymentsRevision: SEEN, purpose: 'page' },
    ]);
  });

  it('without a purpose it is the button on the page of a sale, the strictest case', async () => {
    expect((await POST(post({}))).status).toBe(200);
    expect(mocks.voidTicket.mock.calls[0]![3]).toEqual({
      paymentsRevision: SEEN,
      purpose: 'page',
    });
  });

  it('passes the payments that never arrived and the reason', async () => {
    const body = {
      refund: 'none',
      neverArrived: ['11111111-1111-4111-8111-111111111111'],
      reason: 'not in the bank',
    };
    expect((await POST(post(body))).status).toBe(200);
    expect(mocks.voidTicket.mock.calls[0]![3]).toMatchObject(body);
    await expect(POST(post({ neverArrived: ['plin'] }))).rejects.toMatchObject({ status: 400 });
  });

  it('400s on an unknown refund kind', async () => {
    await expect(POST(post({ refund: 'cheque' }))).rejects.toMatchObject({ status: 400 });
    expect(mocks.voidTicket).not.toHaveBeenCalled();
  });

  it('passes the purpose and the reason on, and refuses anyone who may not manage the till', async () => {
    const body = {
      purpose: 'page',
      reason: 'Charged by mistake',
      refund: 'none',
      paymentsRevision: SEEN,
    };
    expect((await POST(post(body))).status).toBe(200);
    expect(mocks.voidTicket.mock.calls[0]![3]).toEqual(body);
    expect(mocks.capability).toHaveBeenCalledWith({}, 'pos', 'manage');

    mocks.capability.mockRejectedValueOnce({ status: 403 });
    await expect(POST(post(body))).rejects.toMatchObject({ status: 403 });
    expect(mocks.voidTicket).toHaveBeenCalledTimes(1);
  });

  it('a request without the payments the person saw is refused, whatever it is for', async () => {
    for (const purpose of [undefined, 'page', 'till', 'appointment', 'recharge'])
      await expect(POST(post({ purpose, paymentsRevision: undefined }))).rejects.toMatchObject({
        status: 400,
      });
    await expect(POST(post({ purpose: 'other' }))).rejects.toMatchObject({ status: 400 });
    expect(mocks.voidTicket).not.toHaveBeenCalled();
  });

  it('cancelling an appointment also needs the right the agenda asks for', async () => {
    const body = { purpose: 'appointment', bookingId: '11111111-1111-4111-8111-111111111111' };
    expect((await POST(post(body))).status).toBe(200);
    expect(mocks.voidTicket.mock.calls[0]![3]).toMatchObject(body);
    expect(mocks.capability.mock.calls.map((c) => c[2])).toEqual(['manage', 'edit']);
    mocks.capability.mockResolvedValueOnce(undefined).mockRejectedValueOnce({ status: 403 });
    await expect(POST(post(body))).rejects.toMatchObject({ status: 403 });
    expect(mocks.voidTicket).toHaveBeenCalledTimes(1);
  });

  it('accepts a missed-visit confirmation only with agenda purpose and a booking ID', async () => {
    const bookingId = '11111111-1111-4111-8111-111111111111';
    const body = { purpose: 'appointment', bookingId, preserveMissedVisit: true };
    expect((await POST(post(body))).status).toBe(200);
    expect(mocks.voidTicket.mock.calls[0]![3]).toMatchObject(body);
    expect(mocks.capability.mock.calls.map((c) => c[2])).toEqual(['manage', 'edit']);
    for (const invalid of [{ purpose: 'page' }, { bookingId: undefined }]) {
      await expect(POST(post({ ...body, ...invalid }))).rejects.toMatchObject({ status: 400 });
    }
    expect(mocks.voidTicket).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'r1', '[["cash",100,true]]', 'a'.repeat(65)])(
    '400s on payments that are not a digest: %j',
    async (paymentsRevision) => {
      await expect(POST(post({ paymentsRevision }))).rejects.toMatchObject({ status: 400 });
      expect(mocks.voidTicket).not.toHaveBeenCalled();
    },
  );

  it.each(['void_reason_required', 'void_reason_too_long'])('maps %s to 400', async (code) => {
    mocks.voidTicket.mockRejectedValue(new PosError('refused', code));
    expect((await POST(post({}))).status).toBe(400);
  });

  it.each([
    'no_open_shift',
    'no_party',
    'void_too_old',
    'void_missed_visit_changed',
    'void_future_sale',
    'payments_changed',
    'emitted',
    'emission_pending',
  ])('maps %s to 409 {error, code}', async (code) => {
    mocks.voidTicket.mockRejectedValue(new PosError('refused', code));
    const res = await POST(post({ refund: 'cash' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'refused', code });
  });

  it('an unexpected failure leaves without the values of the request', async () => {
    const failed = Object.assign(
      new Error('Failed query: update "pos_tickets"\nparams: void,Private words'),
      {
        params: ['void', 'Private words'],
        cause: Object.assign(new Error('refused'), {
          code: '23514',
          detail: 'Failing row contains (Private words).',
        }),
      },
    );
    mocks.voidTicket.mockRejectedValue(failed);
    const thrown = await Promise.resolve(POST(post({ refund: 'none' }))).catch((e: Error) => e);
    expect(thrown).toMatchObject({ message: 'Error 23514' });
    expect(inspect(thrown, { depth: 9, showHidden: true })).not.toContain('Private words');
  });
});
