import { beforeEach, describe, expect, it, vi } from 'vitest';
import { error } from '@sveltejs/kit';
const calls = vi.hoisted(() => ({ gate: vi.fn(), ctx: vi.fn(), get: vi.fn(), confirm: vi.fn() }));
vi.mock('$server/auth/core-ctx', () => ({ requireCoreCtx: calls.ctx }));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: calls.gate }));
vi.mock('$server/services/stock-physical-counts', async () => ({
  countEntryInput: (await import('$lib/stock/physical-count-contracts'))
    .physicalCountConfirmationSchema,
  confirmPhysicalCount: calls.confirm,
  getCountOccurrence: calls.get,
}));
import { GET, POST } from './+server';
const id = '10000000-0000-4000-8000-000000000001';
const itemId = '20000000-0000-4000-8000-000000000002';
const ctx = { tenantId: 'org-a', profileId: 'staff' };
const body = {
  revision: 1,
  entries: [{ itemId, quantity: '0' }],
  observedAt: '2026-12-01T10:00:00Z',
  confirm: true,
};
const event = (input: unknown) =>
  ({
    locals: {},
    params: { id },
    request: new Request('http://localhost/api/stock/counts/' + id, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
  }) as never;
beforeEach(() => {
  vi.clearAllMocks();
  calls.ctx.mockResolvedValue(ctx);
  calls.get.mockResolvedValue({ id });
  calls.confirm.mockResolvedValue({ id, confirmed: true });
});
describe('physical count capability HTTP boundary', () => {
  it('uses authenticated organization context and requires an explicit confirmation', async () => {
    await expect(POST(event({ ...body, confirm: false }))).rejects.toMatchObject({ status: 400 });
    expect(calls.confirm).not.toHaveBeenCalled();
    expect((await POST(event(body))).status).toBe(200);
    expect(calls.confirm).toHaveBeenCalledWith(ctx, id, body);
    expect(calls.gate).toHaveBeenCalledWith({}, 'stock', 'edit');
  });
  it('rejects caller-supplied organization and snapshot fields', async () => {
    await expect(POST(event({ ...body, orgId: 'org-b', systemQty: '900' }))).rejects.toMatchObject({
      status: 400,
    });
    expect(calls.confirm).not.toHaveBeenCalled();
  });
  it('denies the write before calling the capability when the role is insufficient', async () => {
    calls.gate.mockRejectedValueOnce(error(403));
    await expect(POST(event(body))).rejects.toMatchObject({ status: 403 });
    expect(calls.confirm).not.toHaveBeenCalled();
  });
  it('reads through the scoped direct capability under Stock view', async () => {
    const response = await GET(event(body));
    expect(await response.json()).toEqual({ id });
    expect(calls.get).toHaveBeenCalledWith(ctx, id);
    expect(calls.gate).toHaveBeenCalledWith({}, 'stock', 'view');
  });
});
