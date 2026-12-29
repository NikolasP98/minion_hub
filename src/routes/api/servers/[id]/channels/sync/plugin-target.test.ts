import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  credentials: vi.fn(),
  instanceCall: vi.fn(),
  leasedCall: vi.fn(),
  values: vi.fn(),
  off: vi.fn(),
  reconcile: vi.fn(),
}));
const ctx = {
  gatewayId: 'addressed-gateway',
  tenantId: 'fixture-org',
  profileId: 'fixture-profile',
};
vi.mock('$server/auth/core-ctx', () => ({ getServerCtx: async () => ctx }));
vi.mock('$server/services/gateway.pg.service', () => ({
  getGatewayCredentialsById: h.credentials,
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  gatewayCallAsUser: h.leasedCall,
  gatewayCallToInstance: h.instanceCall,
}));
vi.mock('$server/services/plugin-org.service', () => ({ listOffPluginIds: h.off }));
vi.mock('$server/services/org-config-sync.service', () => ({
  unwrapConfigSnapshot: (snapshot: { config: unknown }) => snapshot.config,
  reconcileOrgConfigSafe: h.reconcile,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_scope: object, fn: (tx: object) => unknown) =>
    fn({ insert: () => ({ values: h.values }) }),
}));

import { POST } from './+server';

function inventory(gateway: string) {
  const telegram = `${gateway}-tg`;
  const whatsapp = `${gateway}-wa`;
  return {
    config: {
      channels: {
        telegram: { accounts: { [telegram]: { enabled: true } } },
        whatsapp: { accounts: { [whatsapp]: { enabled: true } } },
        accountOrgs: {
          telegram: { [telegram]: [ctx.tenantId] },
          whatsapp: { [whatsapp]: [ctx.tenantId] },
        },
      },
    },
  };
}

it('imports only On accounts from the same explicit gateway whose switch was checked', async () => {
  h.credentials.mockResolvedValue({ url: 'ws://127.0.0.1:19991', token: 'addressed-test-token' });
  h.instanceCall.mockResolvedValue(inventory('addressed'));
  h.leasedCall.mockResolvedValue(inventory('leased'));
  h.off.mockImplementation(async (_ctx, gatewayId) =>
    gatewayId === ctx.gatewayId ? ['whatsapp'] : ['telegram'],
  );
  h.values.mockReturnValue({ onConflictDoUpdate: () => ({ returning: async () => [] }) });
  const response = await POST({ params: { id: 'known-server' }, locals: {} } as never);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ok: true,
    imported: 1,
    skipped: [{ type: 'whatsapp', accountId: 'addressed-wa', code: 'plugin_disabled' }],
  });
  expect(h.credentials).toHaveBeenCalledExactlyOnceWith(ctx.gatewayId, ctx.tenantId);
  expect(h.off).toHaveBeenCalledExactlyOnceWith(ctx, ctx.gatewayId);
  expect(h.instanceCall).toHaveBeenCalledExactlyOnceWith(
    'ws://127.0.0.1:19991',
    'addressed-test-token',
    'config.get',
    {},
    { timeoutMs: 5000 },
  );
  expect(h.leasedCall).not.toHaveBeenCalled();
  expect(h.values).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      tenantId: ctx.tenantId,
      gatewayId: ctx.gatewayId,
      accountId: 'addressed-tg',
      type: 'telegram',
    }),
  );
  expect(h.reconcile).toHaveBeenCalledExactlyOnceWith(ctx.gatewayId);
});
