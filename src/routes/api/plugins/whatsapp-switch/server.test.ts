import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  ctx: vi.fn(),
  target: vi.fn(),
  channel: vi.fn(),
}));

vi.mock('$server/auth/authorize', () => ({ requireAuth: mocks.auth }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: mocks.ctx }));
vi.mock('$server/gateway-channel', () => ({ currentBuildChannel: mocks.channel }));
vi.mock('$server/services/whatsapp-page.service', () => ({
  resolveWhatsAppPageTarget: mocks.target,
}));

import { GET } from './+server';

const read = (query = '') =>
  GET({
    locals: {},
    url: new URL(`http://localhost/api/plugins/whatsapp-switch?${query}`),
  } as Parameters<typeof GET>[0]);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.ctx.mockResolvedValue({ tenantId: 'org-a' });
  mocks.channel.mockReturnValue('prd');
  mocks.target.mockResolvedValue({ status: 'plugin_disabled', gateway: { id: 'gateway-a' } });
});

describe('WhatsApp switch snapshot', () => {
  it('returns the persisted switch scoped to the authenticated tenant and disables caching', async () => {
    const response = await read('orgId=org-a&buildChannel=prd&gatewayId=gateway-a');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ enabled: false });
    expect(mocks.auth).toHaveBeenCalled();
    expect(mocks.target).toHaveBeenCalledWith({ tenantId: 'org-a' });
  });

  it.each(['orgId=org-b', 'buildChannel=dev', 'gatewayId=gateway-b'])(
    'returns a scoped conflict for %s instead of applying another view’s switch',
    async (query) => {
      const response = await read(query);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ code: 'switch_scope_changed' });
    },
  );

  it('keeps the ordinary read response for clients without a scope', async () => {
    mocks.target.mockResolvedValue({ status: 'no_gateway', gateway: null });
    expect(await (await read()).json()).toEqual({ enabled: true });
  });
});
