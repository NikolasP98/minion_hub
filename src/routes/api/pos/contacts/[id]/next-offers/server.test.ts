import { existsSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './+server';
import type { CoreTx } from '$server/db/with-org-core';
import type { OffersContactRef } from '$server/services/pos-offers-access.service';

const { requireCoreCtx, admit, readOffers } = vi.hoisted(() => ({
  requireCoreCtx: vi.fn(),
  admit: vi.fn(),
  readOffers: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({ requireCoreCtx }));
vi.mock('$server/services/pos-offers-access.service', () => ({ withPosOffersAccess: admit }));
vi.mock('$server/services/pos-next-offers.service', () => ({ readPosNextOffers: readOffers }));

const id = '11111111-1111-4111-8111-111111111111';
const tx = {} as CoreTx;
const contact = { id, partyId: 'fixture-party' };
const ctx = { db: {}, tenantId: 'fixture' };
const member: App.Locals = {
  user: { id: 'fixture', role: 'user', email: 'fixture@invalid.test', displayName: null },
};
const call = (contactId = id, locals = member) =>
  GET({ locals, params: { id: contactId } } as Parameters<typeof GET>[0]);

beforeEach(() => {
  vi.resetAllMocks();
  requireCoreCtx.mockResolvedValue(ctx);
});

describe('GET /api/pos/contacts/[id]/next-offers', () => {
  it('rejects anonymous requests at the handler before opening any context or snapshot', async () => {
    await expect(call(id, {})).rejects.toMatchObject({ status: 401 });
    expect(requireCoreCtx).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });

  it.each([403, 404])(
    'returns %i without querying offers when the snapshot denies access',
    async (status) => {
      admit.mockResolvedValue({ allowed: false, status });
      await expect(call()).rejects.toMatchObject({ status });
      expect(readOffers).not.toHaveBeenCalled();
    },
  );

  it('404s malformed ids before opening the snapshot', async () => {
    await expect(call('bad-id')).rejects.toMatchObject({ status: 404 });
    expect(admit).not.toHaveBeenCalled();
  });

  it('returns authorized offers from the admitted transaction and prevents shared caching', async () => {
    const result = {
      bought: [],
      suggestions: [],
      topSellers: [{ productId: 'fixture', unitPrice: 36 }],
    };
    readOffers.mockResolvedValue(result);
    admit.mockImplementation(
      async (
        _ctx,
        _locals,
        _id,
        read: (tx: CoreTx, contact: OffersContactRef) => Promise<unknown>,
      ) => ({ allowed: true, value: await read(tx, contact) }),
    );
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    await expect(res.json()).resolves.toEqual(result);
    expect(admit).toHaveBeenCalledExactlyOnceWith(ctx, member, id, readOffers);
    expect(readOffers).toHaveBeenCalledExactlyOnceWith(tx, contact);
  });

  it('removes the old CRM filesystem handler', () => {
    expect(existsSync('src/routes/api/crm/contacts/[id]/next-offers/+server.ts')).toBe(false);
  });
});
