import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listOrgCapabilityKeys: vi.fn(),
  selectResults: [] as unknown[][],
  insertValues: vi.fn(),
  pluginState: vi.fn(),
  where: vi.fn(),
}));

/** Minimal chainable drizzle select stand-in — same pattern as
 *  custom-property-entities.service.test.ts. `then` lets `await`/destructure
 *  resolve the queued result for this call. */
function chain(result: unknown[]) {
  const c: Record<string, unknown> = {};
  for (const method of ['from', 'leftJoin', 'orderBy', 'limit']) {
    c[method] = vi.fn(() => c);
  }
  c.where = (condition: unknown) => {
    mocks.where(condition);
    return c;
  };
  c.then = (resolve: (rows: unknown[]) => unknown) => Promise.resolve(result).then(resolve);
  return c;
}

function makeTx() {
  let call = 0;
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
  withOrgCore: vi.fn(async (_ctx: unknown, cb: (tx: ReturnType<typeof makeTx>) => unknown) =>
    cb(makeTx()),
  ),
}));
vi.mock('$server/services/rbac.service', () => ({
  listOrgCapabilityKeys: mocks.listOrgCapabilityKeys,
}));

vi.mock('$server/services/plugin-org.service', () => ({
  resolveOrgPluginState: mocks.pluginState,
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import { listFeed, markRead, unreadCount } from './inbox.service';
import type { CoreCtx } from '$server/auth/core-ctx';

const ctx = { tenantId: 'org-1', profileId: 'profile-1', db: {} } as CoreCtx;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listOrgCapabilityKeys.mockResolvedValue([]);
  mocks.pluginState.mockResolvedValue({ target: { gatewayId: 'gw-1' }, off: [] });
  mocks.selectResults = [];
});

describe("WhatsApp notices follow the viewer's switch", () => {
  it.each([
    ['on', async () => ({ target: { gatewayId: 'gw-1' }, off: ['telegram'] }), false],
    ['off', async () => ({ target: { gatewayId: 'gw-1' }, off: ['whatsapp'] }), true],
    ['without a leased gateway', async () => ({ target: null, off: [] }), true],
  ])('%s', async (_, state, hidden) => {
    mocks.pluginState.mockImplementation(state);
    await listFeed(ctx);
    await unreadCount(ctx);
    const filters = mocks.where.mock.calls.map(
      ([condition]) => new PgDialect().sqlToQuery(condition).params,
    );
    expect(filters.map((params) => params.includes('channel.whatsapp_logged_out'))).toEqual([
      hidden,
      hidden,
    ]);
  });

  it('an unreadable switch fails the feed and the count instead of shortening them', async () => {
    mocks.pluginState.mockRejectedValue(new Error('switch down'));
    await expect(listFeed(ctx)).rejects.toThrow('switch down');
    await expect(unreadCount(ctx)).rejects.toThrow('switch down');
  });

  it('a stored reminder failure no longer names WhatsApp', async () => {
    const old = '2 recordatorios no se enviaron. Revisa el número de WhatsApp en Recordatorios.';
    mocks.selectResults = [
      [
        { kind: 'reminders.send_failed', body: old },
        { kind: 'reminders.account_unlinked', body: old },
      ],
    ];
    expect((await listFeed(ctx)).items.map((item) => item.body)).toEqual([
      '2 recordatorios no se enviaron. Revisa la cuenta de envío en Recordatorios.',
      old,
    ]);
  });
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
