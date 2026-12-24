import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ inventory: vi.fn(), off: vi.fn() }));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async () => ({ tenantId: 'synthetic-org' }),
}));
vi.mock('$server/services/gateway-lease.service', () => ({
  resolveOrgChannelTarget: async () => ({
    gatewayId: 'synthetic-gateway',
    url: 'ws://127.0.0.1:5198',
    token: '',
  }),
}));
vi.mock('$server/services/plugin-org.service', () => ({ listOffPluginIds: h.off }));
vi.mock('$lib/server/gateway-rpc', () => ({
  gatewayCallToInstance: h.inventory,
  toHttpUrl: (url: string) => url.replace('ws:', 'http:'),
  isHiddenPluginId: () => false,
}));

import { load } from './+page.server';

const entry = (pluginId: string, slot: string, entrypoint: string) => ({
  pluginId,
  slot,
  entrypoint,
  title: 'Synthetic plugin',
  description: 'Fixture',
  orgEnabled: true,
});
const open = (id: string) =>
  load({
    locals: { orgId: 'synthetic-org' },
    params: { id },
    url: new URL(`http://127.0.0.1/plugins/${id}`),
    depends: vi.fn(),
  } as never);

beforeEach(() => {
  h.off.mockResolvedValue([]);
  h.inventory.mockResolvedValue({
    entries: [
      entry('whatsapp', 'plugins.controlCenter', 'console.html'),
      entry('whatsapp', 'settings.plugins', 'settings.html'),
      entry('meta-graph', 'settings.plugins', 'settings.html'),
    ],
  });
});

describe('/plugins/[id] load', () => {
  it('serves the matching control-center slot on the current org gateway', async () => {
    await expect(open('whatsapp')).resolves.toMatchObject({
      entry: { entrypoint: 'console.html' },
    });
    expect(h.inventory).toHaveBeenCalledWith('ws://127.0.0.1:5198', '', 'plugins.ui.list', {
      orgId: 'synthetic-org',
    });
  });

  it('refuses a direct Off control center even when the manifest claims On', async () => {
    h.off.mockResolvedValue(['whatsapp']);
    await expect(open('whatsapp')).rejects.toMatchObject({ status: 404 });
  });

  it('W0-9 preserves WhatsApp when Meta is Off, and Meta has no control center in either state', async () => {
    await expect(open('meta-graph')).rejects.toMatchObject({ status: 404 });
    h.off.mockResolvedValue(['meta-graph']);
    await expect(open('meta-graph')).rejects.toMatchObject({ status: 404 });
    await expect(open('whatsapp')).resolves.toMatchObject({
      entry: { entrypoint: 'console.html' },
    });
  });
});
