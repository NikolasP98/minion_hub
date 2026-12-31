import { beforeEach, expect, it, vi } from 'vitest';
import { PosError } from '$server/services/pos/errors';

const mocks = vi.hoisted(() => ({ mark: vi.fn(), gate: vi.fn() }));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: () => Promise.resolve({ db: {}, tenantId: 'org-1', profileId: 'me' }),
}));
vi.mock('$server/services/modules.service', () => ({
  isModuleEnabled: () => Promise.resolve(true),
}));
vi.mock('$server/services/rbac.service', () => ({
  requireOrgCapability: (...args: unknown[]) => mocks.gate(...args),
}));
vi.mock('$server/services/pos/never-arrived', () => ({
  markPaymentsNeverArrived: (...args: unknown[]) => mocks.mark(...args),
}));
import { POST } from './+server';

const P1 = '11111111-1111-4111-8111-111111111111';
const post = (body: unknown) =>
  ({
    locals: {},
    params: { id: 't1' },
    request: new Request('http://localhost/', { method: 'POST', body: JSON.stringify(body) }),
  }) as unknown as Parameters<typeof POST>[0];

beforeEach(() => vi.resetAllMocks());

it('marks the payments for a manager of the till', async () => {
  expect((await POST(post({ paymentIds: [P1] }))).status).toBe(200);
  expect(mocks.gate.mock.calls[0]!.slice(1)).toEqual(['pos', 'manage']);
  expect(mocks.mark.mock.calls[0]!.slice(1)).toEqual([
    't1',
    { paymentIds: [P1], actor: { id: 'me', name: null } },
  ]);
});

it('writes nothing without the permission or with a bad body', async () => {
  await expect(POST(post({ paymentIds: [] }))).rejects.toMatchObject({ status: 400 });
  mocks.gate.mockRejectedValue({ status: 403 });
  await expect(POST(post({ paymentIds: [P1] }))).rejects.toMatchObject({ status: 403 });
  expect(mocks.mark).not.toHaveBeenCalled();
});

it.each(['not_void', 'money_returned', 'stored_value'])('maps %s to 409', async (code) => {
  mocks.mark.mockRejectedValue(new PosError('refused', code));
  const res = await POST(post({ paymentIds: [P1] }));
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: 'refused', code });
});
