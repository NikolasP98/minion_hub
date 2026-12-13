import { describe, expect, it, vi } from 'vitest';
import { getGatewayHttpUrlForUser, pluginsUiList } from '$lib/server/gateway-rpc';
import { load } from './+page.server';

vi.mock('$lib/server/gateway-rpc', () => ({
  pluginsUiList: vi.fn(async () => []),
  getGatewayHttpUrlForUser: vi.fn(async () => 'http://org-gateway'),
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: async () => {} }));

describe('/settings/plugins +page.server', () => {
  it('loads the manifest and iframe origin for the same active organisation', async () => {
    const data = await load({
      locals: { orgId: 'org-a' },
      url: new URL('http://hub/settings/plugins'),
    } as Parameters<typeof load>[0]);
    expect(data).toMatchObject({ gatewayBaseUrl: 'http://org-gateway' });
    expect(pluginsUiList).toHaveBeenCalledWith(undefined, 'org-a');
    expect(getGatewayHttpUrlForUser).toHaveBeenCalledWith(undefined, 'org-a');
  });
});
