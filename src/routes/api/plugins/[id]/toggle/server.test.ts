import { error } from '@sveltejs/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireOrgCapability: vi.fn(),
  getCoreCtx: vi.fn(),
  resolveGateway: vi.fn(),
  setDisabled: vi.fn(),
  gatewayCall: vi.fn(),
  strictCall: vi.fn(),
  readLive: vi.fn(),
  persistLease: vi.fn(),
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: m.requireOrgCapability }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: m.getCoreCtx }));
vi.mock('$server/services/org-config-sync.service', () => ({
  setPluginDisabledForOrg: m.setDisabled,
  setWhatsAppDisabledForLease: m.persistLease,
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  resolveOrgGatewayRpc: m.resolveGateway,
  gatewayCallToInstance: m.strictCall,
}));

vi.mock('$server/services/gateway-lease.service', () => ({ readLiveOrgGateway: m.readLive }));

import { POST } from './+server';

const binding = { orgId: 'org-a', channel: 'prd', gatewayId: 'gw-1', acquiredAt: '123' };
const held = {
  gatewayId: 'gw-1',
  url: 'ws://gateway.invalid',
  token: 'test-token',
  acquiredAt: '123',
};
const call = (target: unknown = binding, id = 'whatsapp') =>
  POST({
    locals: { user: { id: 'u', role: 'user' } },
    params: { id },
    request: new Request('http://x', {
      method: 'POST',
      body: JSON.stringify({ enabled: false, target }),
    }),
  } as unknown as Parameters<typeof POST>[0]);

beforeEach(() => {
  vi.clearAllMocks();
  m.getCoreCtx.mockResolvedValue({ tenantId: 'org-a', profileId: 'p' });
  m.resolveGateway.mockReset().mockResolvedValue({ gatewayId: 'gw-1', call: m.gatewayCall });
  m.readLive.mockResolvedValue(held);
  m.persistLease.mockResolvedValue(true);
  m.strictCall.mockResolvedValue({ ok: true, restartRequired: false });
  m.gatewayCall.mockResolvedValue({ ok: true, restartRequired: false });
});

describe('POST /api/plugins/[id]/toggle (spec 045 N4)', () => {
  it('403s a plain member before any write or gateway call', async () => {
    m.requireOrgCapability.mockImplementation(async () => error(403, 'settings: manage required'));
    await expect(call()).rejects.toMatchObject({ status: 403 });
    expect(m.requireOrgCapability).toHaveBeenCalledWith(expect.anything(), 'settings', 'manage');
    expect(m.setDisabled).not.toHaveBeenCalled();
    expect(m.resolveGateway).not.toHaveBeenCalled();
    expect(m.gatewayCall).not.toHaveBeenCalled();
  });

  it('lets an org owner/admin or platform admin through', async () => {
    m.requireOrgCapability.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(200);
    expect(m.readLive).toHaveBeenCalledWith('org-a', 'prd');
    expect(m.persistLease).toHaveBeenCalledWith(
      expect.anything(),
      { ...held, channel: 'prd' },
      true,
    );
    expect(m.strictCall).toHaveBeenCalledWith(held.url, held.token, 'plugins.org.set', {
      pluginId: 'whatsapp',
      orgId: 'org-a',
      enabled: false,
    });
  });

  it('does not persist the toggle when no org gateway is available', async () => {
    m.requireOrgCapability.mockResolvedValue(null);
    m.readLive.mockResolvedValue(null);
    expect((await call()).status).toBe(409);
    expect(m.persistLease).not.toHaveBeenCalled();
    expect(m.setDisabled).not.toHaveBeenCalled();
    expect(m.gatewayCall).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...binding, orgId: 'org-b' },
    { ...binding, channel: 'dev' },
    { ...binding, gatewayId: 'gw-replacement' },
    { ...binding, acquiredAt: 'older' },
  ])('rejects a missing or stale target before persistence or RPC (%j)', async (target) => {
    m.requireOrgCapability.mockResolvedValue(null);
    expect((await call(target)).status).toBe(409);
    expect(m.persistLease).not.toHaveBeenCalled();
    expect(m.strictCall).not.toHaveBeenCalled();
  });

  it('does not call the gateway when the transactional lease recheck rejects drift', async () => {
    m.requireOrgCapability.mockResolvedValue(null);
    m.persistLease.mockResolvedValue(false);
    expect((await call()).status).toBe(409);
    expect(m.strictCall).not.toHaveBeenCalled();
  });

  it('keeps the established sibling plugin route', async () => {
    m.requireOrgCapability.mockResolvedValue(null);
    expect((await call(null, 'telegram')).status).toBe(200);
    expect(m.setDisabled).toHaveBeenCalledWith(expect.anything(), 'gw-1', 'telegram', true);
    expect(m.readLive).not.toHaveBeenCalled();
  });

  it('settings:manage is held by owner and admin, not by a member', async () => {
    const { defaultCaps, legacyRoleKey } = await vi.importActual<
      typeof import('$server/services/rbac.service')
    >('$server/services/rbac.service');
    const canManage = (role: string) => defaultCaps(legacyRoleKey(role), 'settings').manage;
    expect(['owner', 'admin', 'member'].map(canManage)).toEqual([true, true, false]);
  });
});
