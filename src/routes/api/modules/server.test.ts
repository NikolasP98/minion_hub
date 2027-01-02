import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OperatorAuthorityError } from '$server/auth/active-operator-principal';
import { PUT } from './+server';

const { readAuthority, values, tx } = vi.hoisted(() => {
  const values = vi.fn(() => ({ onConflictDoUpdate: async () => undefined }));
  return {
    values,
    tx: {
      insert: () => ({ values }),
      execute: async () => [],
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    },
    readAuthority: vi.fn(),
  };
});

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_scope: unknown, work: (transaction: unknown) => unknown) => work(tx),
}));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async (locals: App.Locals) => ({
    db: {},
    tenantId: locals.tenantCtx?.tenantId,
    profileId: locals.user?.supabaseId,
  }),
}));
vi.mock('$server/services/rbac.service', async (original) => ({
  ...(await original<typeof import('$server/services/rbac.service')>()),
  resolveFreshOperatorCapabilitiesForWriteInTransaction: readAuthority,
}));
vi.mock('@minion-stack/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@minion-stack/cache')>()),
  invalidateTags: vi.fn(),
}));

const ownOrg = '00000000-0000-4000-8000-000000000010';
const otherOrg = '00000000-0000-4000-8000-000000000020';
const actor = '00000000-0000-4000-8000-000000000030';
const holding = (role: string, manage: boolean) => ({
  roleModel: 'legacy',
  membershipRole: 'member',
  roles: [role],
  realRoles: [role],
  capabilities: { can: () => manage },
});
function put(org = ownOrg, role = 'user', extra: Record<string, unknown> = {}) {
  return PUT({
    locals: { tenantCtx: { tenantId: org }, user: { role, supabaseId: actor } },
    request: new Request('http://localhost/api/modules', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ moduleId: 'susii', enabled: false, ...extra }),
    }),
  } as Parameters<typeof PUT>[0]);
}

describe('organization module switch saves', () => {
  beforeEach(() => vi.resetAllMocks());

  it.each(['owner', 'admin'])(
    'allows an organization %s in their own organization',
    async (role) => {
      readAuthority.mockResolvedValue(holding(role, true));
      expect((await put()).status).toBe(200);
      expect(readAuthority).toHaveBeenCalledWith(tx, ownOrg, actor);
      expect(values).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: ownOrg, enabled: false, moduleId: 'susii' }),
      );
    },
  );

  it('refuses the same operator in an organization where they lack membership', async () => {
    readAuthority.mockRejectedValue(new OperatorAuthorityError('operator_principal_inactive'));
    await expect(put(otherOrg)).rejects.toMatchObject({ status: 403 });
    expect(readAuthority).toHaveBeenCalledWith(tx, otherOrg, actor);
    expect(values).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'refuses a member, even when delegated settings management is %s',
    async (manage) => {
      readAuthority.mockResolvedValue(holding('staff', manage));
      await expect(put()).rejects.toMatchObject({ status: 403 });
      expect(values).not.toHaveBeenCalled();
    },
  );

  it('honors an organization administrator’s capability restrictions', async () => {
    readAuthority.mockResolvedValue(holding('admin', false));
    await expect(put()).rejects.toMatchObject({ status: 403 });
    expect(values).not.toHaveBeenCalled();
  });

  it('does not let the request body choose another organization', async () => {
    await expect(put(ownOrg, 'admin', { orgId: otherOrg })).rejects.toMatchObject({ status: 400 });
    expect(values).not.toHaveBeenCalled();
  });

  it('preserves platform administrator access in the resolved organization', async () => {
    expect((await put(ownOrg, 'admin')).status).toBe(200);
    expect(readAuthority).not.toHaveBeenCalled();
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ orgId: ownOrg }));
  });
});
