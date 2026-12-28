import { beforeEach, describe, expect, it, vi } from 'vitest';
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

function post(body: unknown) {
  return {
    locals: {},
    params: { id: 't1' },
    request: new Request('http://localhost/api/pos/tickets/t1/void', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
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
      { refund: 'credit' },
    ]);
  });

  it('an empty object leaves the refund to the service default (cash)', async () => {
    expect((await POST(post({}))).status).toBe(200);
    expect(mocks.voidTicket.mock.calls[0]![3]).toEqual({});
  });

  it('400s on an unknown refund kind', async () => {
    await expect(POST(post({ refund: 'cheque' }))).rejects.toMatchObject({ status: 400 });
    expect(mocks.voidTicket).not.toHaveBeenCalled();
  });

  it('passes the page flag and the reason on, and refuses anyone who may not manage the till', async () => {
    const body = { salePage: true, reason: 'Charged by mistake', refund: 'none' };
    expect((await POST(post(body))).status).toBe(200);
    expect(mocks.voidTicket.mock.calls[0]![3]).toEqual(body);
    expect(mocks.capability).toHaveBeenCalledWith({}, 'pos', 'manage');

    mocks.capability.mockRejectedValueOnce({ status: 403 });
    await expect(POST(post(body))).rejects.toMatchObject({ status: 403 });
    expect(mocks.voidTicket).toHaveBeenCalledTimes(1);
  });

  it.each(['void_reason_required', 'void_reason_too_long'])('maps %s to 400', async (code) => {
    mocks.voidTicket.mockRejectedValue(new PosError('refused', code));
    expect((await POST(post({ salePage: true }))).status).toBe(400);
  });

  it.each([
    'no_open_shift',
    'no_party',
    'void_too_old',
    'emitted',
    'credit_returns',
    'credit_mismatch',
  ])('maps %s to 409 {error, code}', async (code) => {
    mocks.voidTicket.mockRejectedValue(new PosError('refused', code));
    const res = await POST(post({ refund: 'cash' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'refused', code });
  });
});
