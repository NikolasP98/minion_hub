import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listOrgCapabilityKeys: vi.fn(),
  fresh: vi.fn(),
  locking: vi.fn(),
  withOrgCore: vi.fn(),
  snapshot: vi.fn(),
  selectResults: [] as unknown[][],
  insertValues: vi.fn(),
}));

/** Minimal chainable drizzle select stand-in — same pattern as
 *  custom-property-entities.service.test.ts. `then` lets `await`/destructure
 *  resolve the queued result for this call. */
function chain(result: unknown[]) {
  const c: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'leftJoin', 'limit', 'orderBy']) {
    c[method] = vi.fn(() => c);
  }
  c.then = (resolve: (rows: unknown[]) => unknown) => Promise.resolve(result).then(resolve);
  return c;
}

let call = 0;
function makeTx() {
  return {
    select: vi.fn(() => chain(mocks.selectResults[call++] ?? [])),
    insert: vi.fn(() => ({
      values: (v: unknown) => {
        mocks.insertValues(v);
        return { onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) };
      },
    })),
  };
}

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: mocks.withOrgCore,
  applyOrgTxScope: vi.fn(),
}));
vi.mock('$server/db/pg-client', async (load) => ({
  ...(await load<typeof import('$server/db/pg-client')>()),
  getOrgTransactionDb: () => ({ transaction: mocks.snapshot }),
}));
vi.mock('$server/services/rbac.service', () => ({
  listOrgCapabilityKeys: mocks.listOrgCapabilityKeys,
  resolveFreshCapabilitiesReadOnlyInTransaction: mocks.fresh,
  // The write-admission check takes the Stock and authority locks: no feed read may call it.
  resolveFreshOperatorCapabilitiesForWriteInTransaction: mocks.locking,
}));

import { listFeed, markRead, unreadCount } from './inbox.service';
import type { CoreCtx } from '$server/auth/core-ctx';

const ctx = { tenantId: 'org-1', profileId: 'profile-1', db: {} } as CoreCtx;

beforeEach(() => {
  vi.clearAllMocks();
  call = 0;
  mocks.listOrgCapabilityKeys.mockResolvedValue([]);
  mocks.withOrgCore.mockImplementation(
    async (_ctx: unknown, cb: (tx: ReturnType<typeof makeTx>) => unknown) => cb(makeTx()),
  );
  mocks.snapshot.mockImplementation(async (cb: (tx: unknown) => unknown) => cb({}));
  mocks.fresh.mockResolvedValue({ capabilities: { can: () => false } });
  mocks.locking.mockResolvedValue({ capabilities: { can: () => true } });
});

describe('markRead', () => {
  it('marks every other unread row sharing the clicked href, same statement', async () => {
    mocks.selectResults = [
      [{ id: 'clicked-id', href: '/changelog' }], // clicked-row lookup
      [{ id: 'clicked-id' }, { id: 'other-id' }], // unread rows sharing that href
    ];

    const ids = await markRead(ctx, 'clicked-id');

    expect(ids).toEqual(['clicked-id', 'other-id']);
    expect(mocks.insertValues).toHaveBeenCalledTimes(1);
    expect(mocks.insertValues).toHaveBeenCalledWith([
      { profileId: 'profile-1', notificationId: 'clicked-id', readAt: expect.any(Date) },
      { profileId: 'profile-1', notificationId: 'other-id', readAt: expect.any(Date) },
    ]);
  });

  it('falls back to just the clicked id when it has no href to fan out on', async () => {
    mocks.selectResults = [[{ id: 'clicked-id', href: null }], []];

    const ids = await markRead(ctx, 'clicked-id');

    expect(ids).toEqual(['clicked-id']);
  });

  it('throws 404 when the clicked row is not visible to this reader', async () => {
    mocks.selectResults = [[]];

    await expect(markRead(ctx, 'missing-id')).rejects.toMatchObject({ status: 404 });
  });
});

describe('Stock count rows in the feed', () => {
  const created = new Date('2026-12-31T00:00:00Z');
  const plain = { id: 'plain', kind: 'release.note', createdAt: created };
  const count = { id: 'count', kind: 'stock.physical_count.due', createdAt: created };

  it('a feed without count rows costs one transaction and no authority read', async () => {
    mocks.selectResults = [[plain], [{ count: 1, counts: 0 }]];

    expect((await listFeed(ctx)).items).toEqual([plain]);
    expect(await unreadCount(ctx)).toBe(1);

    expect(mocks.withOrgCore).toHaveBeenCalledTimes(2);
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.fresh).not.toHaveBeenCalled();
    expect(mocks.locking).not.toHaveBeenCalled();
  });

  it('reads live Stock access lock-free, outside the feed transaction, only when count rows appear', async () => {
    mocks.fresh.mockResolvedValue({ capabilities: { can: () => true } });
    mocks.selectResults = [
      [count, plain],
      [count, plain],
    ];

    expect((await listFeed(ctx)).items).toEqual([count, plain]);

    expect(mocks.snapshot).toHaveBeenCalledTimes(1);
    expect(mocks.snapshot.mock.calls[0][1]).toEqual({
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    });
    expect(mocks.fresh).toHaveBeenCalledWith(expect.anything(), 'org-1', 'profile-1');
    // The first feed transaction had returned before the snapshot was opened.
    expect(mocks.withOrgCore.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.snapshot.mock.invocationCallOrder[0],
    );
  });

  it.each([
    [
      'refused',
      Object.assign(new Error('operator_principal_inactive'), {
        code: 'operator_principal_inactive',
      }),
    ],
    ['failed', new Error('connection lost')],
  ])(
    'a %s authority read leaves the count rows out and never fails the feed',
    async (_n, cause) => {
      mocks.snapshot.mockRejectedValue(cause);
      mocks.selectResults = [
        [count, plain],
        [plain],
        [{ count: 2, counts: 1 }],
        [{ count: 1, counts: 0 }],
      ];

      expect((await listFeed(ctx)).items).toEqual([plain]);
      expect(await unreadCount(ctx)).toBe(1);
    },
  );

  it('marking a count row read writes nothing before live access is known and 404s when it is refused', async () => {
    mocks.selectResults = [[{ id: 'count', href: '/stock/counts/1', isCount: true }], [], []];

    await expect(markRead(ctx, 'count')).rejects.toMatchObject({ status: 404 });
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });
});
