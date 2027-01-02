// @vitest-environment happy-dom
// The menu, palette, shortcuts and page checks read one rule: whoever is offered a page can open it.
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  page: { data: {} as Record<string, unknown>, status: 200, url: new URL('http://localhost/') },
  caps: undefined as unknown,
  nav: undefined as unknown,
  goto: vi.fn(async (_url: string, _opts?: unknown) => {}),
}));
vi.mock('$app/state', () => ({ page: h.page }));
vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$lib/navigation', () => ({ goto: h.goto }));
vi.mock('$lib/state/gateway/gateway-data.svelte', () => ({ visibleAgents: { value: [] } }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ({ tenantId: 'org-1' }) }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => ({}) }));
vi.mock('$server/services/nav-config.service', () => ({ readNavConfig: async () => h.nav }));
vi.mock('$server/services/rbac.service', async (orig) => ({
  ...(await orig<typeof import('$server/services/rbac.service')>()),
  resolveCapabilities: async () => h.caps,
}));

import GNav from '$lib/components/layout/GNav.svelte';
import { canViewPath } from '$lib/access/can.svelte';
import { EMPTY_NAV_CONFIG, type NavConfig } from '$lib/nav/custom-sections';
import { visibleModules } from '$lib/nav/modules';
import { canAccessRoute } from '$lib/routes/route-access-policies';
import { getFilteredCommands } from '$lib/state/ui/command-palette.svelte';
import { requireDataset } from '$server/auth/dataset-ctx';
import {
  capsToLegacyPermissions,
  loadPermissionsForUser,
} from '$server/services/permissions.service';
import {
  buildCapabilities,
  MODULES,
  requireOrgCapability,
  type Module,
} from '$server/services/rbac.service';
import { simulationRouteAllowed } from '$server/services/simulation-navigation';

const ROLE = 'custom-sales';
const row = (module: string, can_view: boolean, role_key = ROLE) => ({
  role_key,
  module,
  can_view,
  can_create: false,
  can_edit: false,
  can_delete: false,
  can_export: false,
  can_manage: false,
});
const locals = {
  user: { id: 'u', role: 'user', supabaseId: 'p' },
  tenantCtx: { tenantId: 'org-1' },
} as unknown as App.Locals;

/** Sign in with `rules` on the custom role: exactly what the layout load hands the client. */
async function signIn(rules: ReturnType<typeof row>[], nav: NavConfig = EMPTY_NAV_CONFIG) {
  h.nav = nav;
  h.caps = buildCapabilities([ROLE], rules);
  h.page.data = {
    user: { role: 'user' },
    permissions: await loadPermissionsForUser(locals, 'u'),
    navConfig: nav,
  };
}
const menu = () =>
  visibleModules({}, canViewPath).flatMap((mod) => mod.items.map((item) => item.href));
const palette = () => getFilteredCommands().flatMap((g) => g.commands.map((c) => c.id));
async function pressGO() {
  h.goto.mockClear();
  render(GNav);
  await fireEvent.keyDown(document, { key: 'g', code: 'KeyG' });
  await fireEvent.keyDown(document, { key: 'o', code: 'KeyO' });
  return h.goto.mock.calls.map(([url]) => url);
}

beforeEach(() => {
  h.page.status = 200;
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('Overview is offered exactly to the roles its page lets in', () => {
  it('a role with the default rules sees it in the menu, palette and shortcut', async () => {
    await signIn([]);
    expect(menu()).toContain('/overview');
    expect(palette()).toContain('page:/overview');
    expect(await pressGO()).toEqual(['/overview']);
    await expect(requireDataset(locals, 'overview')).resolves.toBeTruthy();
  });

  it.each([
    ['an overview-off rule', [row('overview', false)]],
    // A page grant cannot open Overview: its load refuses the whole page.
    [
      'an overview-off rule and a page grant',
      [row('overview', false), row('page:/overview', true)],
    ],
  ])('a role with %s is not offered it, and the server still refuses', async (_name, rules) => {
    await signIn(rules);
    expect(menu()).toContain('/home');
    expect(menu()).not.toContain('/overview');
    expect(palette()).not.toContain('page:/overview');
    expect(await pressGO()).toEqual([]);
    const caps = h.caps as ReturnType<typeof buildCapabilities>;
    expect(simulationRouteAllowed('/overview', { nav: EMPTY_NAV_CONFIG, capabilities: caps })).toBe(
      false,
    );
    await expect(requireDataset(locals, 'overview')).rejects.toMatchObject({
      status: 403,
      body: { message: 'overview: view required' },
    });
    // Opening the page itself goes Home instead (hooks.server.ts sets where).
    const deniedHome = '/es/home?notice=no-access';
    await expect(requireDataset({ ...locals, deniedHome }, 'overview')).rejects.toMatchObject({
      status: 303,
      location: deniedHome,
    });
    await expect(
      requireOrgCapability(
        { ...locals, user: { ...locals.user!, supabaseId: undefined }, deniedHome },
        'overview',
        'view',
      ),
    ).rejects.toMatchObject({ status: 303, location: deniedHome });
  });

  it('Home stays offered and open with every module off, a hidden page rule and a hidden menu entry', async () => {
    const nav: NavConfig = { ...EMPTY_NAV_CONFIG, builtin: { '/home': { hidden: true } } };
    await signIn([...MODULES.map((m) => row(m, false)), row('page:/home', false)], nav);
    const data = h.page.data as { permissions: { pageRules?: Record<string, boolean> } };
    expect(data.permissions.pageRules?.['/home']).toBeUndefined();
    expect(canViewPath('/home')).toBe(true);
    expect(
      visibleModules({ navConfig: nav }, canViewPath).flatMap((mod) =>
        mod.items.map((i) => i.href),
      ),
    ).toEqual(['/home']);
    expect(palette()).toContain('page:/home');
    // The hook reads this value: undefined = the open route policy decides, never a stored denial.
    const caps = h.caps as ReturnType<typeof buildCapabilities>;
    expect(caps.explicitView('page:/home')).toBeUndefined();
    expect(caps.explicitView('page:/overview')).toBeUndefined();
  });

  it('Notifications stays open to every member whatever page rule is stored for it', async () => {
    await signIn([row('page:/notifications', false), row('page:/overview', false)]);
    const data = h.page.data as { permissions: { pageRules?: Record<string, boolean> } };
    // The stored rule for another page still counts; the one for Notifications has no effect.
    expect(data.permissions.pageRules).toEqual({ '/overview': false });
    expect(canViewPath('/notifications')).toBe(true);
    const caps = h.caps as ReturnType<typeof buildCapabilities>;
    expect(caps.explicitView('page:/notifications')).toBeUndefined();
    expect(caps.explicitView('page:/overview')).toBe(false);
  });

  it('a custom menu entry that points at Overview follows the same rule', async () => {
    const nav: NavConfig = {
      ...EMPTY_NAV_CONFIG,
      sections: [
        {
          id: 'sec001',
          slug: 'staff',
          label: 'Staff',
          pages: [{ id: 'k3x9q2', kind: 'link', slug: 'map', label: 'Map', target: '/overview' }],
        },
      ],
    };
    await signIn([], nav);
    expect(canViewPath('/staff/map~k3x9q2')).toBe(true);
    await signIn([row('overview', false), row('page:k3x9q2', true)], nav);
    expect(canViewPath('/staff/map~k3x9q2')).toBe(false);
  });
});

describe('page checks and route rules cannot drift apart', () => {
  // The daily feed needs two modules (scheduling + pos), which one route rule cannot say.
  const ELSEWHERE = new Set(['/notifications/daily']);
  const loads = import.meta.glob('/src/routes/**/+page.server.ts', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  const checks = Object.entries(loads).flatMap(([file, source]) => {
    if (!file.startsWith('/src/routes/(app)/')) return [];
    const route = file.slice('/src/routes'.length, -'/+page.server.ts'.length);
    const path = route.replace(/\/\([^/]*\)/g, '');
    return [...source.matchAll(/requireDataset\(\s*locals,\s*'(\w+)'/g)].map(
      ([, module]) => [path, module as Module] as const,
    );
  });

  it('every page that refuses a role without a module view is closed to it in the route rules', () => {
    expect(checks.map(([path]) => path)).toContain('/overview');
    const open = checks.filter(([path, module]) => {
      expect(MODULES).toContain(module);
      const permissions = new Set(
        capsToLegacyPermissions(buildCapabilities(['owner'], [row(module, false, 'owner')])),
      );
      return !ELSEWHERE.has(path) && canAccessRoute(path, { authenticated: true, permissions });
    });
    expect(open).toEqual([]);
  });
});
