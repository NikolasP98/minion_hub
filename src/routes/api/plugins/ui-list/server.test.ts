import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  legacyList: vi.fn(),
  instanceCall: vi.fn(),
  target: vi.fn(),
  off: vi.fn(),
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  pluginsUiList: h.legacyList,
  gatewayCallToInstance: h.instanceCall,
  getGatewayHttpUrl: async () => 'http://127.0.0.1:19992',
  isHiddenPluginId: (id: string) => ['alert-watcher', 'alerts'].includes(id),
  toHttpUrl: (url: string) => url.replace('ws:', 'http:'),
}));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async (locals: App.Locals) =>
    locals.orgId ? { tenantId: locals.orgId, db: {} } : null,
}));
vi.mock('$server/services/gateway-lease.service', () => ({ resolveOrgChannelTarget: h.target }));
vi.mock('$server/services/plugin-org.service', () => ({ listOffPluginIds: h.off }));

import { GET } from './+server';
import { runWithBuildChannel } from '$server/gateway-channel';
import { orgPluginEntries } from '$lib/server/org-plugin-entries';

const whatsapp = {
  pluginId: 'whatsapp',
  slot: 'settings.plugins',
  orgEnabled: true,
  entrypoint: 'wa.html',
};
const telegram = {
  pluginId: 'telegram',
  slot: 'settings.plugins',
  orgEnabled: false,
  entrypoint: 'tg.html',
};
const syntheticInternalError = 'internal-gateway.test: synthetic private diagnostic';

function request(orgId: string | null = 'org-a') {
  const locals = { user: { id: 'user-id', supabaseId: 'profile-id' }, orgId };
  return runWithBuildChannel('dev', () => GET({ locals } as Parameters<typeof GET>[0]));
}

beforeEach(() => {
  vi.resetAllMocks();
  h.target.mockResolvedValue({
    gatewayId: 'gateway-a',
    url: 'ws://127.0.0.1:19991',
    token: 'fixture-token',
  });
  h.off.mockResolvedValue(['whatsapp']);
  h.legacyList.mockResolvedValue([whatsapp, telegram]);
  h.instanceCall.mockResolvedValue({
    entries: [whatsapp, telegram, { ...telegram, pluginId: 'discord', status: 'disabled' }],
  });
});

describe('GET /api/plugins/ui-list (spec 208 D4)', () => {
  it('projects the committed switch from the same gateway whose inventory it reads', async () => {
    const response = await request();
    expect(await response.json()).toEqual({
      entries: [{ ...telegram, orgEnabled: true }],
      off: ['whatsapp'],
      orgId: 'org-a',
      gatewayId: 'gateway-a',
      buildChannel: 'dev',
    });
    expect(h.target).toHaveBeenCalledExactlyOnceWith('org-a', 'dev');
    expect(h.instanceCall).toHaveBeenCalledExactlyOnceWith(
      'ws://127.0.0.1:19991',
      'fixture-token',
      'plugins.ui.list',
      { orgId: 'org-a' },
    );
    expect(h.legacyList).not.toHaveBeenCalled();
  });

  it('applies committed Off during an inventory failure and never exposes the raw error', async () => {
    h.legacyList.mockRejectedValue(new Error(syntheticInternalError));
    h.instanceCall.mockRejectedValue(new Error(syntheticInternalError));
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await request();
      const body = await response.json();
      expect(JSON.stringify(body)).not.toContain(syntheticInternalError);
      expect(body).toEqual({
        entries: [],
        off: ['whatsapp'],
        orgId: 'org-a',
        gatewayId: 'gateway-a',
        buildChannel: 'dev',
        error: 'plugin_inventory_unavailable',
      });
      expect(
        log.mock.calls.flat().some((value) => String(value).includes(syntheticInternalError)),
      ).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('keeps the Off plugin identifier in one field when its icon uses the same key', async () => {
    h.instanceCall.mockResolvedValue({
      entries: [{ ...whatsapp, title: 'WhatsApp', icon: 'whatsapp', description: '' }],
    });
    const inventory = await runWithBuildChannel('dev', () =>
      orgPluginEntries({ orgId: 'org-a' } as App.Locals),
    );
    expect(inventory.offEntries).toEqual([
      { pluginId: 'whatsapp', title: 'WhatsApp', description: '', orgEnabled: false },
    ]);
  });

  it('reports an unknown switch without leaking the cause or calling the gateway', async () => {
    h.off.mockRejectedValue(new Error(syntheticInternalError));
    const response = await request();
    expect(await response.json()).toEqual({
      entries: [],
      off: null,
      orgId: 'org-a',
      gatewayId: 'gateway-a',
      buildChannel: 'dev',
      error: 'plugin_state_unavailable',
    });
    expect(h.instanceCall).not.toHaveBeenCalled();
  });

  it('returns an empty inventory without an active org', async () => {
    const response = await request(null);
    expect(await response.json()).toEqual({
      entries: [],
      off: [],
      orgId: null,
      gatewayId: null,
      buildChannel: 'dev',
    });
    expect(h.instanceCall).not.toHaveBeenCalled();
    expect(h.legacyList).not.toHaveBeenCalled();
  });
});
