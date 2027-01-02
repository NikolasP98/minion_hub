import { beforeEach, describe, expect, it, vi } from 'vitest';
import { channels, gateway } from '@minion-stack/db/pg';

const fixture = vi.hoisted(() => ({
  select: vi.fn(),
  gatewayCall: vi.fn(),
  gatewayCallToInstance: vi.fn(),
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => ({ select: fixture.select }) }));
vi.mock('$lib/server/gateway-rpc', () => ({
  gatewayCall: fixture.gatewayCall,
  gatewayCallToInstance: fixture.gatewayCallToInstance,
}));

import { backfillAllGatewayChannels } from './channel-sync.service';
import { ensureGatewayWhatsappAccountSafe, reconcileOrgConfig } from './org-config-sync.service';

describe('instance config with missing inventory', () => {
  const snapshot = vi.fn();
  const lookup = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    lookup.mockResolvedValue([]);
    snapshot.mockResolvedValue([{ type: 'whatsapp', accountId: 'account', orgId: 'org' }]);
    fixture.select.mockImplementation(() => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === gateway) return { limit: lookup };
          if (table === channels) return snapshot();
          return Promise.resolve([]);
        },
      }),
    }));
  });

  it.each([
    ['account registration', () => ensureGatewayWhatsappAccountSafe('removed', 'account', 'label')],
    ['channel backfill', () => backfillAllGatewayChannels('removed')],
    ['config reconciliation', () => reconcileOrgConfig('removed')],
  ] as const)('refuses %s without using either credential path', async (operation, run) => {
    await expect(run()).rejects.toThrow('The named gateway no longer exists.');
    if (operation === 'config reconciliation') {
      expect(snapshot).toHaveBeenCalledBefore(lookup);
    }
    expect(fixture.gatewayCall).not.toHaveBeenCalled();
    expect(fixture.gatewayCallToInstance).not.toHaveBeenCalled();
  });
});
