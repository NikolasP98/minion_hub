import { describe, test, expect, vi, beforeEach } from 'vitest';

const readNavConfig = vi.hoisted(() => vi.fn());
const resolveCapabilities = vi.hoisted(() => vi.fn());
vi.mock('./nav-config.service', () => ({ readNavConfig }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => ({}) }));
vi.mock('./rbac.service', async (orig) => ({
  ...(await orig<typeof import('./rbac.service')>()),
  resolveCapabilities,
}));

import { capsToLegacyPermissions, loadPermissionsForUser } from './permissions.service';
import { buildCapabilities } from './rbac.service';
import { requiredViewPermForPath } from '$lib/permissions';
import { templateCaps } from './role-templates';
import { routeAccessPolicyIdForPath } from '$lib/routes/route-access-policies';

const permsFor = (...roles: string[]) =>
  new Set(capsToLegacyPermissions(buildCapabilities(roles, [])));

describe('capsToLegacyPermissions — RBAC → legacy nav vocab', () => {
  const roleActions = ['view', 'create', 'edit', 'delete', 'manage'] as const;
  const rule = (role_key: string, module: string, enabled: readonly string[]) => ({
    role_key,
    module,
    can_view: enabled.includes('view'),
    can_create: enabled.includes('create'),
    can_edit: enabled.includes('edit'),
    can_delete: enabled.includes('delete'),
    can_export: enabled.includes('export'),
    can_manage: enabled.includes('manage'),
  });
  test('role CRUD strings map independently to each explicit roles action', () => {
    for (const action of roleActions) {
      const enabled = action === 'view' ? ['view'] : ['view', action];
      const p = new Set(
        capsToLegacyPermissions(
          buildCapabilities(['custom-reader'], [rule('custom-reader', 'roles', enabled)]),
        ),
      );
      expect(roleActions.filter((a) => p.has(`roles:${a}`))).toEqual(enabled);
      expect(p.has('users:manage')).toBe(false);
    }
  });
  test('flows expose view, create, edit and delete independently', () => {
    const flowPerms = (p: Set<string>) => [...p].filter((key) => key.startsWith('flows:'));
    expect(flowPerms(permsFor('manager'))).toEqual(['flows:view']);
    expect(flowPerms(permsFor('owner'))).toEqual([
      'flows:view',
      'flows:create',
      'flows:edit',
      'flows:delete',
    ]);
    const caps = buildCapabilities(
      ['custom-flow-editor'],
      [rule('custom-flow-editor', 'flows', ['view', 'edit'])],
    );
    expect(flowPerms(new Set(capsToLegacyPermissions(caps)))).toEqual(['flows:view', 'flows:edit']);
  });
  test('Team management never implies role CRUD', () => {
    const p = new Set(
      capsToLegacyPermissions(
        buildCapabilities(
          ['custom-team'],
          [rule('custom-team', 'users', ['view', 'create', 'edit', 'delete', 'export', 'manage'])],
        ),
      ),
    );
    expect(p.has('users:manage')).toBe(true);
    expect(roleActions.filter((a) => p.has(`roles:${a}`))).toEqual([]);
  });
  test('explicit role denial remains effective even when an admin role manages Team', () => {
    const p = new Set(
      capsToLegacyPermissions(buildCapabilities(['admin'], [rule('admin', 'roles', [])])),
    );
    expect(p.has('users:manage')).toBe(true);
    expect(roleActions.filter((a) => p.has(`roles:${a}`))).toEqual([]);
  });
  test('Manager template grants role CRUD while Staff and Viewer templates grant none', () => {
    for (const template of ['manager', 'staff', 'viewer'] as const) {
      const caps = templateCaps(template, 'roles');
      const p = new Set(
        capsToLegacyPermissions(
          buildCapabilities(
            ['custom-template'],
            [
              rule(
                'custom-template',
                'roles',
                Object.entries(caps)
                  .filter(([, value]) => value)
                  .map(([action]) => action),
              ),
            ],
          ),
        ),
      );
      expect(roleActions.filter((a) => p.has(`roles:${a}`))).toEqual(
        template === 'manager' ? ['view', 'create', 'edit', 'delete'] : [],
      );
      expect(p.has('users:manage')).toBe(false);
    }
  });
  test('owner gets the full admin surface', () => {
    const p = permsFor('owner');
    for (const perm of [
      'settings:manage',
      'users:remove',
      'agents:delete',
      'roles:manage',
      'module:admin',
    ]) {
      expect(p.has(perm)).toBe(true);
    }
  });

  test('legacy manager keeps platform reads without inheriting role access from Team', () => {
    const p = permsFor('manager');
    // All read perms a legacy "user" had:
    for (const v of [
      'agents:view',
      'sessions:view',
      'channels:view',
      'skills:view',
      'settings:view',
      'users:view',
      'billing:view',
      'hosts:view',
      'workshop:view',
    ]) {
      expect(p.has(v)).toBe(true);
    }
    // Nav groups still visible:
    expect(p.has('module:admin')).toBe(true);
    expect(p.has('module:operations')).toBe(true);
    // But NOT admin/destructive writes:
    expect(p.has('settings:manage')).toBe(false);
    expect(p.has('users:remove')).toBe(false);
    expect(p.has('agents:edit')).toBe(false);
    expect(p.has('roles:view')).toBe(false);
    expect(p.has('roles:create')).toBe(false);
    expect(p.has('roles:edit')).toBe(false);
    expect(p.has('roles:delete')).toBe(false);
  });

  test('viewer is business-read only — no platform nav', () => {
    const p = permsFor('viewer');
    expect(p.has('module:admin')).toBe(false);
    expect(p.has('settings:view')).toBe(false);
    expect(p.has('agents:view')).toBe(false);
    expect(p.has('users:view')).toBe(false);
  });

  test('multi-role unions (viewer+admin → full)', () => {
    const p = permsFor('viewer', 'admin');
    expect(p.has('settings:manage')).toBe(true);
  });

  test('viewer gets every business *:view (the nav + route guard gate)', () => {
    const p = permsFor('viewer');
    for (const v of [
      'crm:view',
      'finance:view',
      'sales:view',
      'scheduling:view',
      'support:view',
      'projects:view',
      'memberships:view',
      'comms:view',
    ]) {
      expect(p.has(v)).toBe(true);
    }
    // ...but NO platform-module view (admin modules default to NONE for viewer)
    for (const v of ['agents:view', 'channels:view', 'flows:view', 'marketplace:view']) {
      expect(p.has(v)).toBe(false);
    }
  });

  test('manager gets platform-module *:view (admin modules default to VIEW)', () => {
    const p = permsFor('manager');
    for (const v of [
      'agents:view',
      'channels:view',
      'flows:view',
      'marketplace:view',
      'reliability:view',
    ]) {
      expect(p.has(v)).toBe(true);
    }
    // manager has admin-module VIEW only — NOT users:manage (owner/admin only)
    expect(p.has('users:manage')).toBe(false);
  });

  test('owner gets users:manage + reliability:view (RBAC-migrated gates)', () => {
    const p = permsFor('owner');
    expect(p.has('users:manage')).toBe(true);
    expect(p.has('reliability:view')).toBe(true);
  });

  test('action-level business perms mirror apiWriteCapability (create/edit/delete/export/manage)', () => {
    // owner: full RWXE+manage on business modules (DEFAULT_MATRIX ALL)
    const owner = permsFor('owner');
    for (const perm of [
      'crm:edit',
      'crm:delete',
      'crm:export',
      'finance:edit',
      'sales:edit',
      'scheduling:edit',
      'support:edit',
      'projects:edit',
    ]) {
      expect(owner.has(perm)).toBe(true);
    }

    // viewer: view-only, no business action perms
    const viewer = permsFor('viewer');
    for (const perm of ['crm:create', 'crm:edit', 'crm:delete', 'crm:export', 'crm:manage']) {
      expect(viewer.has(perm)).toBe(false);
    }

    // manager: RWXE on business modules (create/edit/export) but not delete/manage
    const manager = permsFor('manager');
    expect(manager.has('crm:create')).toBe(true);
    expect(manager.has('crm:edit')).toBe(true);
    expect(manager.has('crm:export')).toBe(true);
    expect(manager.has('crm:delete')).toBe(false);
    expect(manager.has('crm:manage')).toBe(false);
  });

  test('per-org override disabling crm view strips crm:view (the reported bug)', () => {
    const noView = {
      role_key: 'viewer',
      module: 'crm',
      can_view: false,
      can_create: false,
      can_edit: false,
      can_delete: false,
      can_export: false,
      can_manage: false,
    };
    const p = new Set(capsToLegacyPermissions(buildCapabilities(['viewer'], [noView])));
    expect(p.has('crm:view')).toBe(false);
    // other modules untouched
    expect(p.has('finance:view')).toBe(true);
  });
});

describe('requiredViewPermForPath — central route guard mapping', () => {
  test('business routes map to their view perm (longest prefix, subpaths)', () => {
    // module landing dashboards are their own sub-resource (exact match)
    expect(requiredViewPermForPath('/crm')).toBe('crm.dashboard:view');
    expect(requiredViewPermForPath('/crm/abc-123')).toBe('crm:view');
    expect(requiredViewPermForPath('/finances/invoices')).toBe('finance:view');
    expect(requiredViewPermForPath('/workforce/projects')).toBe('projects:view');
  });

  test('platform routes map to their module view perm', () => {
    expect(requiredViewPermForPath('/agents')).toBe('agents:view');
    expect(requiredViewPermForPath('/agents/autonomous')).toBe('agents:view');
    expect(requiredViewPermForPath('/capabilities')).toBe('agents:view');
    expect(requiredViewPermForPath('/prompt')).toBe('agents:view');
    expect(requiredViewPermForPath('/flow-editor')).toBe('flows:view');
    expect(requiredViewPermForPath('/channels')).toBe('channels:view');
    expect(requiredViewPermForPath('/marketplace')).toBe('marketplace.dashboard:view');
    expect(requiredViewPermForPath('/marketplace/x')).toBe('marketplace:view');
    expect(requiredViewPermForPath('/reliability')).toBe('reliability.dashboard:view');
  });

  test('section sub-resources map to sub view perm (longest prefix beats parent)', () => {
    expect(requiredViewPermForPath('/crm/insights')).toBe('crm.insights:view');
    expect(requiredViewPermForPath('/finances/purchases')).toBe('finance.purchases:view');
    expect(requiredViewPermForPath('/scheduling/event-types/x')).toBe(
      'scheduling.event-types:view',
    );
    // a CRM subpath with no registered sub-resource falls back to the parent
    expect(requiredViewPermForPath('/crm/customers')).toBe('crm:view');
  });

  test('deliberately ungated routes stay open (personal/admin-own-guard/universal)', () => {
    expect(requiredViewPermForPath('/overview')).toBe('overview:view');
    expect(requiredViewPermForPath('/home')).toBeNull();
    expect(requiredViewPermForPath('/settings')).toBeNull();
    expect(requiredViewPermForPath('/team')).toBe('scheduling:view'); // HR page (spec 2026-09-02-hub-team-hr-module)
    expect(requiredViewPermForPath('/crmfoo')).toBeNull(); // not a real prefix boundary
  });
  test('role settings use a role-view policy while the legacy view adapter stays nullable', () => {
    expect(routeAccessPolicyIdForPath('/settings/roles')).toBe('org-capability:roles:view');
    expect(requiredViewPermForPath('/settings/roles')).toBeNull();
  });
});

describe('loadPermissionsForUser — page view strings (spec 037)', () => {
  const nav = {
    version: 1,
    builtin: {},
    builtinSections: {},
    sections: [
      {
        id: 'st4ff1',
        slug: 'staff',
        label: 'Staff',
        pages: [
          { id: 'k3x9q2', kind: 'link', slug: 'sell', label: 'Sell', target: '/pos/sell' },
          {
            id: 'a1b2c3',
            kind: 'main',
            slug: 'appts',
            label: 'Appts',
            target: '/pos/appointments',
          },
        ],
      },
    ],
  };
  const row = (module: string, can_view: boolean) => ({
    role_key: 'staff',
    module,
    can_view,
    can_create: false,
    can_edit: false,
    can_delete: false,
    can_export: false,
    can_manage: false,
  });
  const run = async (
    roles: string[],
    rows: ReturnType<typeof row>[] = [],
    user = { supabaseId: 'p1' },
  ) => {
    resolveCapabilities.mockResolvedValue(buildCapabilities(roles, rows));
    const out = await loadPermissionsForUser(
      { tenantCtx: { tenantId: 'org-a' }, user } as never,
      'u1',
    );
    return new Set(out.permissions);
  };
  beforeEach(() => {
    vi.clearAllMocks();
    readNavConfig.mockResolvedValue(nav);
  });

  test('inherits the target rule: staff (has pos:create) sees the Sell link, viewer does not', async () => {
    expect((await run(['staff'])).has('page:k3x9q2:view')).toBe(true);
    expect((await run(['viewer'])).has('page:k3x9q2:view')).toBe(false);
  });
  test('an explicit page row wins over the target rule', async () => {
    expect(
      (await run(['viewer'], [{ ...row('page:k3x9q2', true), role_key: 'viewer' }])).has(
        'page:k3x9q2:view',
      ),
    ).toBe(true);
    expect((await run(['staff'], [row('page:k3x9q2', false)])).has('page:k3x9q2:view')).toBe(false);
  });
  test('a section row applies unless the page has its own row', async () => {
    expect((await run(['staff'], [row('section:st4ff1', false)])).has('page:k3x9q2:view')).toBe(
      false,
    );
    const both = await run(['staff'], [row('section:st4ff1', false), row('page:k3x9q2', true)]);
    expect(both.has('page:k3x9q2:view')).toBe(true);
  });
  test('platform admin gets every instance string', async () => {
    const out = await loadPermissionsForUser(
      { tenantCtx: { tenantId: 'org-a' }, user: { role: 'admin' } } as never,
      'u1',
    );
    expect(out.permissions).toEqual(
      expect.arrayContaining(['page:k3x9q2:view', 'page:a1b2c3:view']),
    );
  });
  test('a failing nav read adds no page strings and does not throw', async () => {
    readNavConfig.mockRejectedValue(new Error('db down'));
    const p = await run(['staff']);
    expect([...p].some((x) => x.startsWith('page:'))).toBe(false);
    expect(p.has('pos:view')).toBe(true);
  });
});
