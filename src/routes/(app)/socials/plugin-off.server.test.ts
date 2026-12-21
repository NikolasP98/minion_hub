import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dashboard: vi.fn(async () => ({ kpis: null, series: [], campaigns: [], posts: [] })),
  pluginState: vi.fn(),
}));
vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: async (_locals: App.Locals, module: string) => ({
    tenantId: 'synthetic-org',
    module,
  }),
  isDenied: () => false,
}));
vi.mock('$server/services/meta/meta-insights.service', () => ({
  extentToRange: () => ({}),
  socialDashboardContext: async () => ({
    hasConnection: true,
    extent: { minDate: null, maxDate: null },
  }),
  socialDashboardData: h.dashboard,
}));
vi.mock('$server/services/finance.service', () => ({
  getFinSettings: async () => ({ timezone: 'UTC' }),
}));
vi.mock('$server/services/plugin-org.service', () => ({ resolveOrgPluginState: h.pluginState }));

import { load } from './+page.server';

it.each(['whatsapp', 'meta-graph'])(
  'W0-9 Socials loads retained dashboard data with %s Off',
  async (plugin) => {
    h.pluginState.mockResolvedValue({ off: [plugin] });
    const depends = vi.fn();
    const data = await load({
      locals: {},
      url: new URL('http://127.0.0.1/socials'),
      depends,
      setHeaders: vi.fn(),
    } as never);
    expect(data).toMatchObject({ ads: { hasConnection: true, campaigns: [], posts: [] } });
    expect(depends).toHaveBeenCalledWith('ads:data');
    expect(h.pluginState).not.toHaveBeenCalled();
  },
);
