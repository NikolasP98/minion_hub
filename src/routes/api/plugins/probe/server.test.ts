import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => vi.fn());
vi.mock('$server/auth/core-ctx', () => ({
  requireCoreCtx: async () => ({ tenantId: 'fixture-org', db: {} }),
}));
vi.mock('$server/services/plugin-org.service', () => ({ resolveOrgPluginState: state }));
vi.mock('$lib/server/gateway-rpc', () => ({
  getGatewayHttpUrlForUser: async () => 'http://127.0.0.1:19991',
  toHttpUrl: (url: string) => url.replace('ws:', 'http:'),
}));

import { GET } from './+server';

it('refuses an Off plugin before probing any gateway asset', async () => {
  state.mockResolvedValue({ target: { url: 'ws://127.0.0.1:19991' }, off: ['whatsapp'] });
  const fetchMock = vi.fn(async () => new Response('fixture asset'));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const response = await GET({
      locals: { orgId: 'fixture-org' },
      url: new URL('http://127.0.0.1/api/plugins/probe?pluginId=whatsapp&subpath=index.html'),
    } as Parameters<typeof GET>[0]);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: 'plugin_disabled' });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
