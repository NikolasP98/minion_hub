/**
 * Smoke tests for server-side load helpers.
 *
 * These verify that each helper:
 *   1. Has the (ctx: LoadCtx, userId: string) => Promise<T> shape.
 *   2. Delegates to the underlying service function.
 *   3. Returns a response that matches the byte-shape of the corresponding
 *      API endpoint.
 *
 * The actual business logic is unit-tested via the existing service tests
 * (roles.service, server.service, user-preferences.service, etc.). Here
 * we only test the shim layer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockListGatewayHostsForUser =
  vi.fn<(profileId: string | null, isAdmin: boolean, orgId: string | null) => Promise<unknown[]>>();
const mockListOrgChannels = vi.fn<(orgId: string | null) => Promise<string[]>>();
vi.mock('../gateway.pg.service', () => ({
  listGatewayHostsForUser: (profileId: string | null, isAdmin: boolean, orgId: string | null) =>
    mockListGatewayHostsForUser(profileId, isAdmin, orgId),
  getOrgGatewayInventory: async (orgId: string | null) => ({
    channels: await mockListOrgChannels(orgId),
    singleGateway: false,
  }),
}));
vi.mock('../gateway-lease.service', () => ({
  resolveChannelEndpoint: vi.fn(async () => null),
}));
// permissions.service reads the org nav config (spec 037); keep the shim test off the DB/cache.
const emptyNav = { version: 1, sections: [], builtin: {}, builtinSections: {} };
vi.mock('../nav-config.service', () => ({ readNavConfig: vi.fn(async () => emptyNav) }));
// The real module imports the icon map + route manifests (slow transform, >5s cold).
vi.mock('$lib/nav/custom-sections', () => ({ EMPTY_NAV_CONFIG: emptyNav, navPageKeys: () => [] }));

beforeEach(() => {
  vi.clearAllMocks();
  mockListOrgChannels.mockResolvedValue([]);
});

// ── permissions.service ──────────────────────────────────────────────────────

describe('loadPermissionsForUser', () => {
  it('derives permissions from the Supabase profile role (no Turso roles read)', async () => {
    const { loadPermissionsForUser, derivePermissionsFromRole } =
      await import('../permissions.service');

    const admin = await loadPermissionsForUser(
      { tenantCtx: { db: {}, tenantId: 't1' } as never, user: { role: 'admin' } as never },
      'u1',
    );
    expect(new Set(admin.permissions)).toEqual(derivePermissionsFromRole('admin'));

    const member = await loadPermissionsForUser(
      { tenantCtx: { db: {}, tenantId: 't1' } as never, user: { role: 'user' } as never },
      'u1',
    );
    expect(new Set(member.permissions)).toEqual(derivePermissionsFromRole('user'));
  });

  it('throws 401 when tenantCtx is absent', async () => {
    const { loadPermissionsForUser } = await import('../permissions.service');
    await expect(loadPermissionsForUser({}, 'u1')).rejects.toMatchObject({ status: 401 });
  });
});

// ── hosts.service ────────────────────────────────────────────────────────────

describe('loadHostsForUser', () => {
  it('returns the Supabase gateway host list as authoritative', async () => {
    mockListGatewayHostsForUser.mockResolvedValue([{ id: 's1', name: 'host-1' }]);
    const { loadHostsForUser } = await import('../hosts.service');

    const result = await loadHostsForUser(
      { user: { supabaseId: 'p1' }, orgId: 'org-A' } as never,
      'u1',
      'admin',
    );
    expect(result).toEqual({
      servers: [{ id: 's1', name: 'host-1' }],
      authoritative: true,
      activeChannel: 'prd',
      orgAssignedHostId: null,
      channels: [],
      defaultChannel: null,
    });
    expect(mockListGatewayHostsForUser).toHaveBeenCalledWith('p1', true, 'org-A');
  });

  it('returns authoritative empty list when no gateways seeded', async () => {
    mockListGatewayHostsForUser.mockResolvedValue([]);
    const { loadHostsForUser } = await import('../hosts.service');

    const result = await loadHostsForUser({ user: { supabaseId: 'p1' } } as never, 'u1', 'user');
    expect(result).toEqual({
      servers: [],
      authoritative: true,
      activeChannel: 'prd',
      orgAssignedHostId: null,
      channels: [],
      defaultChannel: null,
    });
    // Fail closed: no active org ⇒ the scoping arg is null, not "everything".
    expect(mockListGatewayHostsForUser).toHaveBeenCalledWith('p1', false, null);
  });

  it('surfaces the active org-assigned host id (tenancy §3.4), null otherwise', async () => {
    mockListGatewayHostsForUser.mockResolvedValue([
      { id: 's1', name: 'shared', orgId: null },
      { id: 's2', name: 'org-box', orgId: 'org-A' },
    ]);
    const { loadHostsForUser } = await import('../hosts.service');

    const assigned = await loadHostsForUser(
      { user: { supabaseId: 'p1' }, orgId: 'org-A' } as never,
      'u1',
      'user',
    );
    expect(assigned.orgAssignedHostId).toBe('s2');

    const unassigned = await loadHostsForUser(
      { user: { supabaseId: 'p1' }, orgId: 'org-B' } as never,
      'u1',
      'user',
    );
    expect(unassigned.orgAssignedHostId).toBe(null);
  });
});
