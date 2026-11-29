import { describe, it, expect, vi, beforeEach } from 'vitest';

const record = vi.fn();
const requireCap = vi.fn();
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async () => ({ db: {}, tenantId: 'org-1', profileId: 'u1' }),
}));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/rbac.service', () => ({
  requireOrgCapability: (...a: unknown[]) => requireCap(...a),
}));
vi.mock('$server/services/pos.service', () => ({
  recordShiftCashCount: (...a: unknown[]) => record(...a),
  PosError: class extends Error {},
}));

import { POST } from './+server';

const call = (body: unknown) =>
  POST!({
    locals: { user: { displayName: 'Ana' } },
    params: { id: 's1' },
    request: new Request('http://localhost/api/pos/shifts/s1/cash-count', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as never);

beforeEach(() => {
  record.mockReset();
  requireCap.mockReset();
});

describe('POST /api/pos/shifts/:id/cash-count (spec 148 S2)', () => {
  it('needs pos:manage before touching the shift', async () => {
    requireCap.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
    await expect(call({ counted: { cash: 100 } })).rejects.toMatchObject({ status: 403 });
    expect(record).not.toHaveBeenCalled();
  });

  it('records the count for the caller', async () => {
    record.mockResolvedValueOnce({ id: 's1' });
    const res = (await call({ counted: { cash: 100 } })) as Response;
    expect(res.status).toBe(200);
    expect(requireCap).toHaveBeenCalledWith(expect.anything(), 'pos', 'manage');
    expect(record).toHaveBeenCalledWith(expect.anything(), 's1', {
      counted: { cash: 100 },
      actor: { id: 'u1', name: 'Ana' },
    });
  });
});
