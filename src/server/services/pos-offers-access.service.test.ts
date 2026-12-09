import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OperatorAuthorityError } from '$server/auth/active-operator-principal';
import { runWithEffectiveAuthority } from '$server/auth/effective-authority';
import type { CoreCtx } from '$server/auth/core-ctx';
import { createAmbientOrgTx } from '$server/db/ambient-org-tx';
import type { CoreTx } from '$server/db/with-org-core';
import { buildCapabilities } from './rbac.service';
import { withPosOffersAccess } from './pos-offers-access.service';

const { transaction, applyScope, fresh, cachedOwner, execute } = vi.hoisted(() => ({
  transaction: vi.fn(),
  applyScope: vi.fn(),
  fresh: vi.fn(),
  cachedOwner: vi.fn().mockResolvedValue(undefined),
  execute: vi.fn(),
}));
vi.mock('$server/db/pg-client', () => ({ getOrgTransactionDb: () => ({ transaction }) }));
vi.mock('$server/db/with-org-core', () => ({ applyOrgTxScope: applyScope }));
vi.mock('./rbac.service', async (load) => ({
  ...(await load<typeof import('./rbac.service')>()),
  resolveFreshCapabilitiesReadOnlyInTransaction: fresh,
  ownerFilter: cachedOwner,
}));

const id = 'b0000000-0000-4000-8000-000000000001';
const tenantId = 'b0000000-0000-4000-8000-000000000002';
const profileId = 'b0000000-0000-4000-8000-000000000003';
const ctx: CoreCtx = { db: {} as CoreCtx['db'], tenantId, profileId };
const locals: App.Locals = {
  user: {
    id: profileId,
    supabaseId: profileId,
    role: 'user',
    displayName: null,
    email: 'fixture@invalid',
  },
  tenantCtx: { tenantId, db: {} as NonNullable<App.Locals['tenantCtx']>['db'] },
  orgKind: 'business',
};
const tx = { execute };
const contact = { id, partyId: null };
const dialect = new PgDialect();
const readOnlyRule = {
  can_create: false,
  can_edit: false,
  can_delete: false,
  can_export: false,
  can_manage: false,
};
const capabilities = (crm = true, pos = true, owner = false) =>
  buildCapabilities(
    ['viewer'],
    [
      { ...readOnlyRule, role_key: 'viewer', module: 'crm', can_view: crm, if_owner: owner },
      { ...readOnlyRule, role_key: 'viewer', module: 'pos', can_view: pos },
    ],
  );
const reader = vi.fn(() => 'ok');

beforeEach(() => {
  vi.clearAllMocks();
  transaction.mockImplementation((fn) => fn(tx));
  fresh.mockResolvedValue({ capabilities: capabilities() });
  execute
    .mockReset()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([contact]);
});

describe('POS offers snapshot', () => {
  it('rejects an unexpectedly open ambient transaction before trying to acquire one', async () => {
    const ambient = createAmbientOrgTx(tx as unknown as CoreTx, tenantId, profileId);
    await expect(ambient.run(() => withPosOffersAccess(ctx, locals, id, reader))).rejects.toThrow(
      'POS offers cannot share an org transaction',
    );
    expect(transaction).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it('allows default-on modules and unchecked empty app state using one scoped read-only snapshot', async () => {
    await expect(withPosOffersAccess(ctx, locals, id, reader)).resolves.toEqual({
      allowed: true,
      value: 'ok',
    });
    expect(transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    });
    expect(applyScope).toHaveBeenCalledExactlyOnceWith(tx, tenantId, profileId);
    expect(fresh).toHaveBeenCalledExactlyOnceWith(tx, tenantId, profileId);
    expect(reader).toHaveBeenCalledExactlyOnceWith(tx, contact);
  });

  it.each(['crm', 'pos'])(
    'denies fresh missing %s view before reading a contact or offers',
    async (missing) => {
      fresh.mockResolvedValue({ capabilities: capabilities(missing !== 'crm', missing !== 'pos') });
      await expect(withPosOffersAccess(ctx, locals, id, reader)).resolves.toEqual({
        allowed: false,
        status: 403,
      });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(reader).not.toHaveBeenCalled();
    },
  );

  it('uses fresh owner scope even if the legacy owner filter would allow every owner', async () => {
    await expect(cachedOwner()).resolves.toBeUndefined();
    cachedOwner.mockClear();
    fresh.mockResolvedValue({ capabilities: capabilities(true, true, true) });
    execute.mockReset().mockResolvedValue([]);
    await expect(withPosOffersAccess(ctx, locals, id, reader)).resolves.toEqual({
      allowed: false,
      status: 404,
    });
    const query = dialect.sqlToQuery(execute.mock.calls[2][0] as SQL);
    expect(query.sql).toMatch(/and owner_id = \$3::uuid/);
    expect(query.params).toEqual([tenantId, id, profileId]);
    expect(cachedOwner).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it('keeps the platform admin bypass scoped to an active member outside simulation', async () => {
    const admin: App.Locals = { ...locals, user: { ...locals.user!, role: 'admin' } };
    const narrowed = capabilities(true, false, true);
    fresh.mockResolvedValue({ capabilities: narrowed });
    await expect(withPosOffersAccess(ctx, admin, id, reader)).resolves.toMatchObject({
      allowed: true,
    });
    expect(dialect.sqlToQuery(execute.mock.calls[2][0] as SQL).sql).not.toContain('owner_id');
    execute.mockResolvedValue([]);
    reader.mockClear();
    await expect(
      runWithEffectiveAuthority(
        {
          orgId: tenantId,
          profileId,
          roleKey: 'viewer',
          capabilities: narrowed,
          rank: 1,
          generation: 'fixture',
          invalid: false,
        },
        () => withPosOffersAccess(ctx, admin, id, reader),
      ),
    ).resolves.toEqual({ allowed: false, status: 403 });
    expect(reader).not.toHaveBeenCalled();
    fresh.mockRejectedValue(new OperatorAuthorityError('operator_principal_inactive'));
    await expect(withPosOffersAccess(ctx, admin, id, reader)).resolves.toEqual({
      allowed: false,
      status: 403,
    });
  });

  it.each([
    { modules: [], apps: [{ app: 'extras' }], allowed: false },
    { modules: [], apps: [{ app: 'extras' }, { app: 'clinic' }], allowed: true },
    { modules: [{ module_id: 'crm', enabled: false }], apps: [], allowed: false },
    { modules: [{ module_id: 'pos', enabled: false }], apps: [{ app: 'clinic' }], allowed: false },
  ])('applies fresh module and app rows: $modules $apps', async ({ modules, apps, allowed }) => {
    execute
      .mockReset()
      .mockResolvedValueOnce(modules)
      .mockResolvedValueOnce(apps)
      .mockResolvedValueOnce([contact]);
    await expect(withPosOffersAccess(ctx, locals, id, reader)).resolves.toMatchObject({ allowed });
    expect(reader).toHaveBeenCalledTimes(Number(allowed));
  });

  it('rejects personal and unresolved org kinds before opening a transaction', async () => {
    for (const orgKind of ['personal', null] as const) {
      await expect(withPosOffersAccess(ctx, { ...locals, orgKind }, id, reader)).resolves.toEqual({
        allowed: false,
        status: 404,
      });
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it('distinguishes an unreadable app list from a successful empty read', async () => {
    execute
      .mockReset()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('app lookup failed'));
    await expect(withPosOffersAccess(ctx, locals, id, reader)).rejects.toThrow('app lookup failed');
    expect(reader).not.toHaveBeenCalled();
  });
});
