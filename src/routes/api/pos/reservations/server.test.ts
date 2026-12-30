import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ctx: { tenantId: 'org-1' } as { tenantId: string } | null,
  capability: vi.fn(async () => {}),
  find: vi.fn(async () => null),
}));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => h.ctx }));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: h.capability }));
vi.mock('$server/services/pos/unused-reservation', () => ({ findUnusedReservation: h.find }));

const ID = '10000000-0000-4000-8000-000000000001';
async function get(query: string) {
  const { GET } = await import('./+server');
  return GET({ locals: {}, url: new URL(`http://x/api/pos/reservations?${query}`) } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.ctx = { tenantId: 'org-1' };
});

describe('GET /api/pos/reservations', () => {
  it('asks for the POS view permission and searches the caller organization', async () => {
    const res = await get(`partyId=${ID}&productId=${ID}`);
    expect(await res.json()).toEqual({ reservation: null });
    expect(h.capability).toHaveBeenCalledWith({}, 'pos', 'view');
    expect(h.find).toHaveBeenCalledWith(h.ctx, {
      partyId: ID,
      productIds: [ID],
      exceptTicketId: null,
    });
  });

  it('reads nothing without a session, without the permission or with a bad query', async () => {
    await expect(get('partyId=nope&productId=nope')).rejects.toMatchObject({ status: 400 });
    h.capability.mockRejectedValueOnce(Object.assign(new Error(), { status: 403 }));
    await expect(get(`partyId=${ID}&productId=${ID}`)).rejects.toMatchObject({ status: 403 });
    h.ctx = null;
    await expect(get(`partyId=${ID}&productId=${ID}`)).rejects.toMatchObject({ status: 401 });
    expect(h.find).not.toHaveBeenCalled();
  });
});
