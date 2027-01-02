import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveChannelEndpoint, isPluginDisabledForOrg, rejectSimulatedDelegation } = vi.hoisted(
  () => ({
    resolveChannelEndpoint: vi.fn(),
    isPluginDisabledForOrg: vi.fn(),
    rejectSimulatedDelegation: vi.fn(),
  }),
);
vi.mock('$lib/server/gateway-rpc', () => ({ findOrgGatewayRpc: vi.fn() }));
vi.mock('$server/auth/effective-authority', () => ({ rejectSimulatedDelegation }));
vi.mock('./gateway-lease.service', () => ({ resolveChannelEndpoint }));
vi.mock('./plugin-org.service', () => ({ isPluginDisabledForOrg }));

import { whatsAppPageActive } from './whatsapp-page.service';

const ctx = { db: {} as never, tenantId: 'org-1' };

beforeEach(() => {
  vi.resetAllMocks();
  resolveChannelEndpoint.mockResolvedValue({ gatewayId: 'gw-1' });
});

describe('whatsAppPageActive', () => {
  it('follows the plugin switch of the gateway that holds the channel, read on every call', async () => {
    isPluginDisabledForOrg.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(whatsAppPageActive(ctx)).resolves.toBe(true);
    await expect(whatsAppPageActive(ctx)).resolves.toBe(false);
    expect(isPluginDisabledForOrg).toHaveBeenLastCalledWith(ctx, 'gw-1', 'whatsapp');
  });

  it('is off without a gateway for the channel', async () => {
    resolveChannelEndpoint.mockResolvedValue(null);
    await expect(whatsAppPageActive(ctx)).resolves.toBe(false);
  });

  it('still refuses while a role is being simulated', async () => {
    rejectSimulatedDelegation.mockImplementation(() => {
      throw new Error('simulated');
    });
    await expect(whatsAppPageActive(ctx)).rejects.toThrow('simulated');
    expect(resolveChannelEndpoint).not.toHaveBeenCalled();
  });
});
