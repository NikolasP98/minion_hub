import { describe, expect, it, vi, beforeEach } from 'vitest';
import { load } from './+page.server';

const mock = vi.hoisted(() => ({
  list: vi.fn(),
  off: vi.fn(),
  held: vi.fn(),
  requireDataset: vi.fn(),
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  pluginsUiListAt: mock.list,
  toHttpUrl: (url: string) => url.replace(/^ws/, 'http'),
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: async () => {} }));
vi.mock('$server/auth/dataset-ctx', () => ({ requireDataset: mock.requireDataset }));
vi.mock('$server/services/gateway-lease.service', () => ({ readLiveOrgGateway: mock.held }));
vi.mock('$server/services/plugin-org.service', () => ({ isPluginDisabledForOrg: mock.off }));

const held = {
  gatewayId: 'gateway-a',
  acquiredAt: '123',
  url: 'ws://org-gateway',
  token: 'test-token',
};
const read = () =>
  load({
    locals: { orgId: 'org-a' },
    parent: async () => ({}),
    depends: () => {},
    url: new URL('http://hub/settings/plugins'),
  } as unknown as Parameters<typeof load>[0]);

beforeEach(() => {
  vi.clearAllMocks();
  mock.held.mockResolvedValue(held);
  mock.list.mockResolvedValue([]);
  mock.off.mockResolvedValue(false);
  mock.requireDataset.mockResolvedValue({ tenantId: 'org-a' });
});

describe('/settings/plugins +page.server', () => {
  it('binds the manifest, iframe origin and switch to one lease', async () => {
    const data = await read();
    expect(data).toEqual(
      expect.objectContaining({
        gatewayBaseUrl: 'http://org-gateway',
        whatsappEnabled: true,
        whatsappTarget: {
          orgId: 'org-a',
          channel: 'prd',
          gatewayId: 'gateway-a',
          acquiredAt: '123',
        },
      }),
    );
    expect(mock.requireDataset).toHaveBeenCalledWith({ orgId: 'org-a' }, 'settings');
    expect(mock.list).toHaveBeenCalledWith(held, 'org-a');
    expect(mock.off).toHaveBeenCalledWith({ tenantId: 'org-a' }, 'gateway-a', 'whatsapp');
  });

  it.each(['omitted', 'unavailable'])(
    'retains Enable while Off when the manifest is %s',
    async (failure) => {
      mock.off.mockResolvedValue(true);
      if (failure === 'unavailable') mock.list.mockRejectedValueOnce(new Error('timeout'));
      expect(await read()).toMatchObject({
        whatsappEnabled: false,
        entries: [{ pluginId: 'whatsapp', entrypoint: '' }],
      });
    },
  );
});
