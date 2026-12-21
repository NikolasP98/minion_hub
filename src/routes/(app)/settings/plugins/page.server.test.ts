import { describe, it, expect, vi } from 'vitest';

const h = vi.hoisted(() => ({
  inventory: vi.fn(),
  require: vi.fn(),
  summary: vi.fn(),
}));
vi.mock('$lib/server/org-plugin-entries', () => ({ orgPluginEntries: h.inventory }));
vi.mock('$server/auth/dataset-ctx', async (original) => ({
  ...(await original<typeof import('$server/auth/dataset-ctx')>()),
  readDataset: async (_locals: object, _module: string, read: (ctx: object) => Promise<unknown>) =>
    read({ tenantId: 'synthetic-org' }),
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: h.require }));
vi.mock('$server/services/plugin-off-senders', () => ({ loadOffSenderSummary: h.summary }));

describe('/settings/plugins +page.server', () => {
  it('exports a load function', async () => {
    const mod = await import('./+page.server');
    expect(typeof mod.load).toBe('function');
  });

  it('T036 yields the Meta enable row under the current gateway without frame details', async () => {
    const mod = await import('./+page.server');
    const meta = {
      pluginId: 'meta-graph',
      title: 'Meta',
      description: 'Synthetic settings',
      icon: 'meta-graph',
      orgEnabled: false,
    };
    h.inventory.mockResolvedValue({
      entries: [],
      offEntries: [meta],
      off: ['meta-graph'],
      orgId: 'synthetic-org',
      gatewayId: 'synthetic-dev',
      buildChannel: 'dev',
      gatewayBaseUrl: 'http://127.0.0.1:5198',
    });
    h.summary.mockResolvedValue({ 'meta-graph': { confirmed: 2, flowsMaySend: true } });
    const depends = vi.fn();
    const result = await mod.load({
      locals: {},
      depends,
      url: new URL('http://127.0.0.1/settings/plugins'),
    } as never);
    expect(result).toMatchObject({
      entries: [],
      offEntries: [meta],
      gatewayId: 'synthetic-dev',
      buildChannel: 'dev',
    });
    expect(result?.offEntries).toEqual([meta]);
    expect(result?.offSenderSummary).toEqual([{ confirmed: 2, flowsMaySend: true }]);
    expect(h.require).toHaveBeenCalledWith({}, 'settings', 'manage');
    expect(depends).toHaveBeenCalledExactlyOnceWith('settings:plugins');
  });
});
