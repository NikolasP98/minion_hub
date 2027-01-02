vi.mock('./organization-role-policy', () => ({
  loadOrganizationRolePolicy: async () => ({ roleModel: 'legacy', defaultRoleKey: null }),
}));
import { describe, test, expect, vi, beforeEach } from 'vitest';
const policyDelete = vi.hoisted(() => vi.fn());
const transactionalCreate = vi.hoisted(() => vi.fn());
vi.mock('./organization-role-admin.service', () => ({
  createOrganizationRole: transactionalCreate,
}));
vi.mock('./section-access.service', () => ({ deleteRoleAccessCatalog: policyDelete }));

/**
 * Minimal fake Supabase postgrest client — only the query shapes rbac.service
 * actually issues (select/eq/in/order/maybeSingle, insert, upsert w/
 * onConflict, delete, count-head select). Backs the `db` in-memory tables
 * below; reset per test in beforeEach.
 */
type FakeQueryError = { message: string };

const queryErrors: Record<string, FakeQueryError | undefined> = {};

function makeFakeSupabase(db: Record<string, Record<string, unknown>[]>) {
  function builder(table: string) {
    const filters: Array<(r: Record<string, unknown>) => boolean> = [];
    let mode: 'select' | 'insert' | 'upsert' | 'delete' | null = null;
    let payload: Record<string, unknown> | Record<string, unknown>[] | null = null;
    let onConflict: string[] = [];
    let countRequested = false;

    async function run(): Promise<{ data: unknown; error: FakeQueryError | null; count?: number }> {
      const queryError = queryErrors[table];
      if (queryError) return { data: null, error: queryError };
      const rows = (db[table] ??= []);
      if (mode === 'insert') {
        const arr = Array.isArray(payload) ? payload : [payload!];
        rows.push(...arr);
        return { data: arr, error: null };
      }
      if (mode === 'upsert') {
        const arr = Array.isArray(payload) ? payload : [payload!];
        for (const row of arr) {
          const idx = rows.findIndex((r) => onConflict.every((k) => r[k] === row[k]));
          if (idx >= 0) rows[idx] = { ...rows[idx], ...row };
          else rows.push(row);
        }
        return { data: arr, error: null };
      }
      if (mode === 'delete') {
        db[table] = rows.filter((r) => !filters.every((f) => f(r)));
        return { data: [], error: null };
      }
      const filtered = rows.filter((r) => filters.every((f) => f(r)));
      return { data: filtered, error: null, count: countRequested ? filtered.length : undefined };
    }

    const api = {
      select(_cols?: string, o?: { count?: string; head?: boolean }) {
        mode ??= 'select';
        if (o?.count) countRequested = true;
        return api;
      },
      eq(col: string, val: unknown) {
        filters.push((r) => r[col] === val);
        return api;
      },
      in(col: string, vals: unknown[]) {
        filters.push((r) => vals.includes(r[col]));
        return api;
      },
      order() {
        return api;
      },
      insert(row: Record<string, unknown> | Record<string, unknown>[]) {
        mode = 'insert';
        payload = row;
        return api;
      },
      upsert(
        row: Record<string, unknown> | Record<string, unknown>[],
        o?: { onConflict?: string },
      ) {
        mode = 'upsert';
        payload = row;
        onConflict = (o?.onConflict ?? '').split(',').filter(Boolean);
        return api;
      },
      delete() {
        mode = 'delete';
        return api;
      },
      async maybeSingle() {
        const res = await run();
        if (res.error) return res;
        const arr = res.data as Record<string, unknown>[];
        return { data: arr[0] ?? null, error: null };
      },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return run().then(resolve, reject);
      },
    };
    return api;
  }
  return { from: (t: string) => builder(t) };
}

const db: Record<string, Record<string, unknown>[]> = {};
vi.mock('$server/supabase', () => ({ supabaseAdmin: () => makeFakeSupabase(db) }));

function seedSystemCatalog() {
  db.permission_roles = [
    { key: 'owner', name: 'Owner', rank: 100, description: null, is_system: true },
    { key: 'admin', name: 'Admin', rank: 80, description: null, is_system: true },
    { key: 'manager', name: 'Manager', rank: 60, description: null, is_system: true },
    { key: 'staff', name: 'Staff', rank: 40, description: null, is_system: true },
    { key: 'viewer', name: 'Viewer', rank: 20, description: null, is_system: true },
  ];
}

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k];
  for (const k of Object.keys(queryErrors)) delete queryErrors[k];
  seedSystemCatalog();
  db.org_roles = [];
  db.permission_rules = [];
  db.member_roles = [];
});

import {
  buildCapabilities,
  defaultCaps,
  legacyRoleKey,
  apiWriteCapability,
  apiReadCapability,
  normalizeViewDependency,
  listRoleCatalog,
  createCustomRole,
  deleteCustomRole,
  isAssignableRoleKey,
  resolveCapabilities,
  resolveMemberRoleKeys,
  listOrgCapabilityKeys,
} from './rbac.service';

const ROW = (over: Record<string, unknown>) => ({
  role_key: 'viewer',
  module: 'crm',
  can_view: false,
  can_create: false,
  can_edit: false,
  can_delete: false,
  can_export: false,
  can_manage: false,
  ...over,
});

describe('role definition and page policy API actions', () => {
  test('central gates distinguish roleCRUD and policyreset from Team administration', () => {
    expect(apiReadCapability('/api/roles')).toMatchObject({ module: 'roles', action: 'view' });
    expect(apiReadCapability('/api/nav/access')).toMatchObject({ module: 'roles', action: 'edit' });
    expect(apiWriteCapability('/api/roles', 'POST')).toMatchObject({
      module: 'roles',
      action: 'create',
    });
    expect(apiWriteCapability('/api/roles/custom-sales', 'PATCH')).toMatchObject({
      module: 'roles',
      action: 'edit',
    });
    expect(apiWriteCapability('/api/roles/custom-sales', 'DELETE')).toMatchObject({
      module: 'roles',
      action: 'delete',
    });
    expect(apiWriteCapability('/api/roles/overrides', 'DELETE')).toMatchObject({
      module: 'roles',
      action: 'edit',
    });
  });
});

describe('agenda closure gates (spec 147)', () => {
  test('closing and reopening is booking work: scheduling:create or pos:create', () => {
    const id = '0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';
    const need = {
      module: 'scheduling',
      action: 'create',
      anyOf: [{ module: 'pos', action: 'create' }],
    };
    expect(apiWriteCapability('/api/scheduling/closures', 'POST')).toEqual(need);
    expect(apiWriteCapability(`/api/scheduling/closures/${id}/reopen`, 'POST')).toEqual(need);
    // Anything else under the prefix keeps the ordinary scheduling gate.
    expect(apiWriteCapability(`/api/scheduling/closures/${id}`, 'DELETE')).toEqual({
      module: 'scheduling',
      action: 'delete',
    });
  });
});

describe('automation, gateway and organization write gates', () => {
  const need = (path: string, method: string) => apiWriteCapability(path, method);
  test('flows and flow-groups map to the flows module by method', () => {
    expect(need('/api/flows', 'POST')).toEqual({ module: 'flows', action: 'create' });
    expect(need('/api/flows/f1', 'PUT')).toEqual({ module: 'flows', action: 'edit' });
    expect(need('/api/flows/f1', 'DELETE')).toEqual({ module: 'flows', action: 'delete' });
    expect(need('/api/flows/reconcile', 'POST')).toEqual({ module: 'flows', action: 'edit' });
    expect(need('/api/flow-groups', 'POST')).toEqual({ module: 'flows', action: 'create' });
    expect(need('/api/flow-groups/g1', 'PATCH')).toEqual({ module: 'flows', action: 'edit' });
    expect(need('/api/flow-groups/g1', 'DELETE')).toEqual({ module: 'flows', action: 'delete' });
  });
  test('recording a run needs only flows:view; other nested POSTs stay edit', () => {
    // Recording a run adds history and prunes older runs, so it needs edit, not view.
    expect(need('/api/flows/f1/runs', 'POST')).toEqual({ module: 'flows', action: 'edit' });
    expect(need('/api/flows/f1/copilot', 'POST')).toEqual({ module: 'flows', action: 'edit' });
  });
  test('reads stay ungated and neighbouring paths are unchanged', () => {
    expect(need('/api/flows', 'GET')).toBeNull();
    expect(apiReadCapability('/api/flows')).toBeNull();
    expect(apiReadCapability('/api/flow-groups')).toBeNull();
    expect(need('/api/flowsmith', 'POST')).toBeNull();
    expect(need('/api/flow-groupsx', 'POST')).toBeNull();
    expect(need('/api/servers', 'POST')).toBeNull(); // gated in-handler
    expect(need('/api/servers/s1', 'PUT')).toBeNull();
    expect(need('/api/roles', 'POST')).toEqual({ module: 'roles', action: 'create' });
  });
  test('organization rename stays settings:manage', () => {
    expect(need('/api/tenants/me', 'PATCH')).toEqual({ module: 'settings', action: 'manage' });
  });
});

describe('defaultCaps — role tiers', () => {
  test('owner/admin get everything', () => {
    for (const r of ['owner', 'admin']) {
      expect(defaultCaps(r, 'crm').delete).toBe(true);
      expect(defaultCaps(r, 'settings').manage).toBe(true);
    }
  });
  test('manager: full business data, no delete/manage; admin modules view-only', () => {
    expect(defaultCaps('manager', 'finance').export).toBe(true);
    expect(defaultCaps('manager', 'finance').delete).toBe(false);
    expect(defaultCaps('manager', 'settings').view).toBe(true);
    expect(defaultCaps('manager', 'settings').manage).toBe(false);
  });
  test('staff: edit on crm/scheduling/support/comms, read-only finance/sales', () => {
    expect(defaultCaps('staff', 'crm').edit).toBe(true);
    expect(defaultCaps('staff', 'finance').edit).toBe(false);
    expect(defaultCaps('staff', 'finance').view).toBe(true);
    expect(defaultCaps('staff', 'settings').view).toBe(false);
  });
  test('viewer: read business only', () => {
    expect(defaultCaps('viewer', 'crm').view).toBe(true);
    expect(defaultCaps('viewer', 'crm').edit).toBe(false);
    expect(defaultCaps('viewer', 'settings').view).toBe(false);
  });
  test('stock: staff can view+create entries (not manage/delete); viewer is view-only', () => {
    const staff = defaultCaps('staff', 'stock');
    expect(staff.view).toBe(true);
    expect(staff.create).toBe(true);
    expect(staff.edit).toBe(true);
    expect(staff.manage).toBe(false);
    expect(staff.delete).toBe(false);
    const viewer = defaultCaps('viewer', 'stock');
    expect(viewer.view).toBe(true);
    expect(viewer.create).toBe(false);
  });
  test('overview is viewable by every role; unknown role fails closed', () => {
    expect(defaultCaps('viewer', 'overview').view).toBe(true);
    expect(defaultCaps('nonsense', 'crm').view).toBe(false);
  });
  test('pos: staff has create+edit but not manage; viewer is view-only', () => {
    const staff = defaultCaps('staff', 'pos');
    expect(staff.view).toBe(true);
    expect(staff.create).toBe(true);
    expect(staff.edit).toBe(true);
    expect(staff.manage).toBe(false);
    expect(staff.delete).toBe(false);
    const viewer = defaultCaps('viewer', 'pos');
    expect(viewer.view).toBe(true);
    expect(viewer.create).toBe(false);
    expect(viewer.edit).toBe(false);
    expect(viewer.manage).toBe(false);
  });
  test('pos: manager gets manage (unlike other business modules), still no delete', () => {
    const manager = defaultCaps('manager', 'pos');
    expect(manager.manage).toBe(true);
    expect(manager.delete).toBe(false);
    expect(manager.export).toBe(true);
  });
  test('tools (Tool Studio): owner/admin manage, manager view-only, staff/viewer none — same tier as flows/marketplace', () => {
    expect(defaultCaps('owner', 'tools').manage).toBe(true);
    expect(defaultCaps('admin', 'tools').manage).toBe(true);
    expect(defaultCaps('manager', 'tools').view).toBe(true);
    expect(defaultCaps('manager', 'tools').manage).toBe(false);
    expect(defaultCaps('staff', 'tools').view).toBe(false);
    expect(defaultCaps('viewer', 'tools').view).toBe(false);
    // Matches flows/marketplace exactly (both ADMIN_MODULES entries).
    expect(defaultCaps('manager', 'tools')).toEqual(defaultCaps('manager', 'flows'));
  });
});

describe('buildCapabilities — multi-role OR + overrides', () => {
  test('roles OR together (viewer+staff → staff can edit crm)', () => {
    const caps = buildCapabilities(['viewer', 'staff'], []);
    expect(caps.can('crm', 'edit')).toBe(true);
    expect(caps.can('finance', 'edit')).toBe(false);
  });
  test('canRunAnalytics true for any role with a business view; false with no roles', () => {
    expect(buildCapabilities(['viewer'], []).canRunAnalytics()).toBe(true);
    const none = buildCapabilities([], []);
    expect(none.canRunAnalytics()).toBe(false);
    expect(none.can('crm', 'view')).toBe(false);
  });
  test('per-org override beats the code default', () => {
    const caps = buildCapabilities(
      ['staff'],
      [
        {
          role_key: 'staff',
          module: 'finance',
          can_view: true,
          can_create: false,
          can_edit: true, // override: staff normally cannot edit finance
          can_delete: false,
          can_export: false,
          can_manage: false,
        },
      ],
    );
    expect(caps.can('finance', 'edit')).toBe(true);
  });
  test('visibleModules reflects view caps', () => {
    const caps = buildCapabilities(['viewer'], []);
    expect(caps.visibleModules()).toContain('crm');
    expect(caps.visibleModules()).not.toContain('settings');
  });
});

describe('legacyRoleKey — back-compat mapping', () => {
  test('owner/admin pass through; member→manager; unknown→viewer', () => {
    expect(legacyRoleKey('owner')).toBe('owner');
    expect(legacyRoleKey('admin')).toBe('admin');
    expect(legacyRoleKey('member')).toBe('manager');
    expect(legacyRoleKey(null)).toBe('viewer');
  });
});

describe('resolveMemberRoleKeys — shared cached/fresh role selection', () => {
  test('prefers distinct explicit assignments and otherwise uses the legacy fallback', () => {
    expect(resolveMemberRoleKeys(['staff', 'staff', 'viewer'], 'owner')).toEqual([
      'staff',
      'viewer',
    ]);
    expect(resolveMemberRoleKeys([], 'member')).toEqual(['manager']);
  });
});

describe('resolveCapabilities — fail-closed role authority', () => {
  test('rejects a returned member_roles query error instead of falling back', async () => {
    queryErrors.member_roles = { message: 'member roles unavailable' };
    db.organization_members = [{ organization_id: 'org1', profile_id: 'p1', role: 'owner' }];

    await expect(resolveCapabilities('org1', 'p1')).rejects.toThrow(
      'Failed to resolve member role assignments',
    );
  });

  test('rejects a returned legacy membership query error instead of minting viewer', async () => {
    queryErrors.organization_members = { message: 'legacy membership unavailable' };

    await expect(resolveCapabilities('org1', 'p1')).rejects.toThrow(
      'Failed to resolve legacy organization membership',
    );
  });

  test('rejects a returned permission_rules query error', async () => {
    db.member_roles = [{ org_id: 'org1', profile_id: 'p1', role_key: 'staff' }];
    queryErrors.permission_rules = { message: 'permission rules unavailable' };

    await expect(resolveCapabilities('org1', 'p1')).rejects.toThrow(
      'Failed to resolve role permission rules',
    );
  });

  test('does not invent viewer authority when no membership exists', async () => {
    expect((await resolveCapabilities('org1', 'p1')).roles).toEqual([]);
  });

  test('preserves viewer fallback for a present legacy membership with a null role', async () => {
    db.organization_members = [{ organization_id: 'org1', profile_id: 'p1', role: null }];

    expect((await resolveCapabilities('org1', 'p1')).roles).toEqual(['viewer']);
  });
});

describe('listOrgCapabilityKeys — flat module:action keys for inbox role-scope matching', () => {
  test('a manager holds pos:manage; a staff member does not (inbox role-scope basis)', async () => {
    db.member_roles = [{ org_id: 'org1', profile_id: 'manager1', role_key: 'manager' }];
    expect(await listOrgCapabilityKeys('org1', 'manager1')).toContain('pos:manage');

    db.member_roles = [{ org_id: 'org1', profile_id: 'staff1', role_key: 'staff' }];
    expect(await listOrgCapabilityKeys('org1', 'staff1')).not.toContain('pos:manage');
    expect(await listOrgCapabilityKeys('org1', 'staff1')).toContain('pos:view');
  });
});

describe('sub-resource inheritance + view-dependency', () => {
  test('sub-resource inherits parent caps when no explicit override', () => {
    // viewer default: crm = VIEW only → crm.insights inherits VIEW
    const caps = buildCapabilities(['viewer'], []);
    expect(caps.can('crm.insights', 'view')).toBe(true);
    expect(caps.can('crm.insights', 'edit')).toBe(false);
  });
  test('explicit sub-resource override wins over parent', () => {
    // parent crm has view; sub crm.insights explicitly denied view
    const caps = buildCapabilities(['viewer'], [ROW({ module: 'crm.insights', can_view: false })]);
    expect(caps.can('crm', 'view')).toBe(true); // parent default still view
    expect(caps.can('crm.insights', 'view')).toBe(false); // sub overridden off
  });
  test('parent override propagates to inheriting sub-resources', () => {
    // give viewer full crm via override → crm.cleanup (no own override) inherits it
    const caps = buildCapabilities(
      ['viewer'],
      [ROW({ module: 'crm', can_view: true, can_edit: true })],
    );
    expect(caps.can('crm.cleanup', 'edit')).toBe(true);
  });
  test('normalizeViewDependency: view off clears all; view on untouched', () => {
    const offWithExtras = {
      view: false,
      create: true,
      edit: true,
      delete: false,
      export: false,
      manage: false,
    };
    expect(normalizeViewDependency(offWithExtras)).toEqual({
      view: false,
      create: false,
      edit: false,
      delete: false,
      export: false,
      manage: false,
    });
    const onSet = {
      view: true,
      create: true,
      edit: false,
      delete: false,
      export: false,
      manage: false,
    };
    expect(normalizeViewDependency(onSet)).toBe(onSet);
  });
});

describe('ownerScoped — record-level (if-owner)', () => {
  test('a role restricted with if_owner is owner-scoped on that module', () => {
    const caps = buildCapabilities(
      ['viewer'],
      [ROW({ module: 'crm', can_view: true, if_owner: true })],
    );
    expect(caps.can('crm', 'view')).toBe(true);
    expect(caps.ownerScoped('crm')).toBe(true);
  });
  test('no if_owner → full visibility (not scoped)', () => {
    const caps = buildCapabilities(['viewer'], []); // viewer default crm = VIEW, no if_owner
    expect(caps.ownerScoped('crm')).toBe(false);
  });
  test('least-restrictive wins: any role with un-restricted view lifts the scope', () => {
    // staff restricted-to-own on crm, but manager grants un-restricted crm view
    const caps = buildCapabilities(
      ['staff', 'manager'],
      [ROW({ role_key: 'staff', module: 'crm', can_view: true, if_owner: true })],
    );
    expect(caps.ownerScoped('crm')).toBe(false);
  });
  test('not scoped when the role cannot view at all', () => {
    const caps = buildCapabilities(
      ['viewer'],
      [ROW({ module: 'finance', can_view: false, if_owner: true })],
    );
    expect(caps.ownerScoped('finance')).toBe(false);
  });
});

describe('fieldLevel — field-level (sensitive field) tier', () => {
  test('default is 1 (visible) for modules with a sensitive tier', () => {
    const caps = buildCapabilities(['viewer'], []);
    expect(caps.fieldLevel('crm')).toBe(1);
    expect(caps.fieldLevel('finance')).toBe(1);
    // modules without a sensitive tier → 0
    expect(caps.fieldLevel('agents')).toBe(0);
  });
  test('an override can lower a role below the sensitive threshold (mask)', () => {
    const caps = buildCapabilities(
      ['viewer'],
      [ROW({ module: 'crm', can_view: true, field_level: 0 })],
    );
    expect(caps.fieldLevel('crm')).toBe(0); // PII masked
  });
  test('MAX across roles — least-restrictive wins', () => {
    const caps = buildCapabilities(
      ['staff', 'manager'],
      [
        ROW({ role_key: 'staff', module: 'crm', can_view: true, field_level: 0 }),
        ROW({ role_key: 'manager', module: 'crm', can_view: true, field_level: 1 }),
      ],
    );
    expect(caps.fieldLevel('crm')).toBe(1);
  });
});

describe('apiWriteCapability — central hooks write guard mapping', () => {
  test.each(['/api/scheduling/links', '/api/scheduling/event-types'])(
    'preserves collection edit and item delete policy for %s',
    (path) => {
      expect(apiWriteCapability(path, 'POST')).toEqual({ module: 'scheduling', action: 'edit' });
      expect(apiWriteCapability(`${path}/item-a`, 'PATCH')).toEqual({
        module: 'scheduling',
        action: 'edit',
      });
      expect(apiWriteCapability(`${path}/item-a`, 'DELETE')).toEqual({
        module: 'scheduling',
        action: 'delete',
      });
    },
  );
  test('nav config writes are settings:manage; resolve is an ungated read', () => {
    expect(apiWriteCapability('/api/nav/config', 'PUT')).toEqual({
      module: 'settings',
      action: 'manage',
    });
    expect(apiWriteCapability('/api/nav/resolve', 'GET')).toBeNull();
  });
  test('reads are never gated here', () => {
    expect(apiWriteCapability('/api/crm/contacts', 'GET')).toBeNull();
    expect(apiWriteCapability('/api/crm/contacts', 'HEAD')).toBeNull();
  });
  test('business writes map to (module, edit); DELETE→delete', () => {
    expect(apiWriteCapability('/api/crm/contacts', 'POST')).toEqual({
      module: 'crm',
      action: 'edit',
    });
    expect(apiWriteCapability('/api/crm/contacts/abc', 'PATCH')).toEqual({
      module: 'crm',
      action: 'edit',
    });
    expect(apiWriteCapability('/api/crm/tags/abc', 'DELETE')).toEqual({
      module: 'crm',
      action: 'delete',
    });
    expect(apiWriteCapability('/api/finances/purchases', 'PUT')).toEqual({
      module: 'finance',
      action: 'edit',
    });
    expect(apiWriteCapability('/api/sales/orders/x', 'PATCH')).toEqual({
      module: 'sales',
      action: 'edit',
    });
  });
  test('brain search is a read operation even though its query body uses POST', () => {
    expect(
      apiWriteCapability('/api/brains/11111111-1111-4111-8111-111111111111/search', 'POST'),
    ).toEqual({
      module: 'brains',
      action: 'view',
    });
    expect(apiWriteCapability('/api/brains/11111111-1111-4111-8111-111111111111', 'POST')).toEqual({
      module: 'brains',
      action: 'edit',
    });
  });
  test('customer registration from the till: pos/scheduling create also pass', () => {
    // FACES 2026-09-30: staff had crm all-off + pos create, so every POS
    // quick-add lookup/save 403'd. Primary cap unchanged; alternatives added.
    expect(apiWriteCapability('/api/crm/parties', 'POST')).toEqual({
      module: 'crm',
      action: 'create',
      anyOf: [
        { module: 'pos', action: 'create' },
        { module: 'scheduling', action: 'create' },
      ],
    });
    for (const path of ['/api/crm/dni-lookup', '/api/crm/ruc-lookup']) {
      expect(apiWriteCapability(path, 'POST')).toEqual({
        module: 'crm',
        action: 'edit',
        anyOf: [
          { module: 'crm', action: 'create' },
          { module: 'pos', action: 'create' },
          { module: 'scheduling', action: 'create' },
        ],
      });
    }
    // Only the exact collection path, only POST.
    expect(apiWriteCapability('/api/crm/parties/abc', 'PATCH')).toEqual({
      module: 'crm',
      action: 'edit',
    });
  });
  test('work + workforce map to projects (no /api/work ↔ /api/workforce collision)', () => {
    for (const [path, method] of [
      ['/api/work/tasks', 'PATCH'],
      ['/api/work/reassign', 'POST'],
      ['/api/work/reassign/other', 'PATCH'],
    ])
      expect(apiWriteCapability(path, method), `${method} ${path}`).toEqual({
        module: 'projects',
        action: 'edit',
      });
    expect(apiWriteCapability('/api/workforce/anything', 'POST')).toEqual({
      module: 'projects',
      action: 'edit',
    });
    expect(apiWriteCapability('/api/workforce/factory-intake', 'POST')).toEqual({
      module: 'projects',
      action: 'edit',
    });
  });
  test('reassigning in My Work takes edit on any one source area, not on projects', () => {
    expect(apiWriteCapability('/api/work/reassign', 'PATCH')).toEqual({
      module: 'crm',
      action: 'edit',
      anyOf: [
        { module: 'support', action: 'edit' },
        { module: 'sales', action: 'edit' },
      ],
    });
  });
  test('org-config surfaces require settings:manage', () => {
    expect(apiWriteCapability('/api/modules', 'PUT')).toEqual({
      module: 'settings',
      action: 'manage',
    });
    expect(apiWriteCapability('/api/plugins/whatsapp/toggle', 'POST')).toEqual({
      module: 'settings',
      action: 'manage',
    });
    expect(apiWriteCapability('/api/settings/api-keys/some-id', 'DELETE')).toEqual({
      module: 'settings',
      action: 'manage',
    });
    expect(apiWriteCapability('/api/settings/record-locks/policy', 'PUT')).toEqual({
      module: 'settings',
      action: 'manage',
    });
  });
  test('builder writes map agents/skills and tools to their owning modules', () => {
    expect(apiWriteCapability('/api/builder/agents', 'POST')).toEqual({
      module: 'agents',
      action: 'create',
    });
    expect(apiWriteCapability('/api/builder/skills', 'POST')).toEqual({
      module: 'agents',
      action: 'create',
    });
    expect(apiWriteCapability('/api/builder/skills/s1', 'DELETE')).toEqual({
      module: 'agents',
      action: 'delete',
    });
    expect(apiWriteCapability('/api/builder/agent-skills', 'POST')).toEqual({
      module: 'agents',
      action: 'edit',
    });
    expect(apiWriteCapability('/api/builder/tools', 'POST')).toEqual({
      module: 'tools',
      action: 'create',
    });
    expect(apiWriteCapability('/api/builder/tools/t1', 'PUT')).toEqual({
      module: 'tools',
      action: 'edit',
    });
  });
  test('anonymous public booking is excluded', () => {
    expect(apiWriteCapability('/api/scheduling/public/my-slug/book', 'POST')).toBeNull();
  });
  test('ungated prefixes return null', () => {
    expect(apiWriteCapability('/api/agents/x', 'POST')).toBeNull();
    expect(apiWriteCapability('/api/gateway/query', 'POST')).toBeNull();
    expect(apiWriteCapability('/api/messages/ingest', 'POST')).toBeNull();
  });
  test('pos ticket creation maps to (pos, create); other writes to edit; DELETE→delete', () => {
    // Selling a ticket is a new sale record, not an edit of one — it's in
    // CREATE_COLLECTION_ENDPOINTS alongside /api/pos/plans, and matches the
    // explicit `requireOrgCapability(locals, 'pos', 'create')` the route
    // handler itself requires (src/routes/api/pos/tickets/+server.ts).
    expect(apiWriteCapability('/api/pos/tickets', 'POST')).toEqual({
      module: 'pos',
      action: 'create',
    });
    expect(apiWriteCapability('/api/pos/tickets/x/void', 'DELETE')).toEqual({
      module: 'pos',
      action: 'delete',
    });
    expect(apiWriteCapability('/api/pos/tickets/x/schedule', 'PUT')).toEqual({
      module: 'pos',
      action: 'edit',
    });
  });
  test('voiding a sale and the till settings need pos:manage alone; the paths around them do not change', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const allowed = (caps: string[], path: string, method: string) => {
      const need = apiWriteCapability(path, method)!;
      return caps.includes(`${need.module}:${need.action}`);
    };
    for (const [path, method] of [
      [`/api/pos/tickets/${id}/void`, 'POST'],
      ['/api/pos/settings', 'PUT'],
    ]) {
      expect(allowed(['pos:view', 'pos:manage'], path, method)).toBe(true);
      expect(allowed(['pos:view', 'pos:edit'], path, method)).toBe(false);
    }
    for (const [path, method] of [
      [`/api/pos/tickets/${id}/void/x`, 'POST'],
      [`/api/pos/tickets/${id}/schedule`, 'POST'],
      [`/api/pos/tickets/${id}`, 'PATCH'],
      ['/api/pos/settings/x', 'PUT'],
      ['/api/pos/settings', 'PATCH'],
    ])
      expect(apiWriteCapability(path, method)).toEqual({ module: 'pos', action: 'edit' });
  });
});

describe('custom roles — capability resolution (buildCapabilities takes any role key)', () => {
  test('a custom-* key with its own override resolves like any role', () => {
    const caps = buildCapabilities(
      ['custom-senior-support'],
      [
        ROW({
          role_key: 'custom-senior-support',
          module: 'support',
          can_view: true,
          can_edit: true,
        }),
      ],
    );
    expect(caps.can('support', 'edit')).toBe(true);
    expect(caps.can('finance', 'view')).toBe(false); // no override + unknown-role default is NONE
  });
});

describe('org-roles — catalog union', () => {
  test("listRoleCatalog unions system roles with this org's custom roles, ranked", () => {
    db.org_roles = [
      {
        org_id: 'org1',
        key: 'custom-senior-support',
        name: 'Senior Support',
        rank: 40,
        source_role_key: 'staff',
      },
    ];
    return listRoleCatalog('org1').then((cat) => {
      // Same rank (40) as staff — stable sort keeps system-catalog order for ties.
      expect(cat.map((c) => c.key)).toEqual([
        'owner',
        'admin',
        'manager',
        'staff',
        'custom-senior-support',
        'viewer',
      ]);
      expect(cat.find((c) => c.key === 'custom-senior-support')?.isCustom).toBe(true);
    });
  });
  test("a different org does not see this org's custom role", async () => {
    db.org_roles = [
      {
        org_id: 'org1',
        key: 'custom-senior-support',
        name: 'Senior Support',
        rank: 40,
        source_role_key: 'staff',
      },
    ];
    const cat = await listRoleCatalog('org2');
    expect(cat.some((c) => c.key === 'custom-senior-support')).toBe(false);
  });
});

describe('isAssignableRoleKey', () => {
  test('system keys are always assignable', async () => {
    expect(await isAssignableRoleKey('org1', 'staff')).toBe(true);
  });
  test('a custom key is assignable only in the org that owns it', async () => {
    db.org_roles = [
      { org_id: 'org1', key: 'custom-x', name: 'X', rank: 40, source_role_key: 'staff' },
    ];
    expect(await isAssignableRoleKey('org1', 'custom-x')).toBe(true);
    expect(await isAssignableRoleKey('org2', 'custom-x')).toBe(false);
  });
  test('unknown / non-string keys are rejected', async () => {
    expect(await isAssignableRoleKey('org1', 'nonsense')).toBe(false);
    expect(await isAssignableRoleKey('org1', undefined)).toBe(false);
  });
});

describe('createCustomRole — authenticated compatibility adapter', () => {
  test('delegates the legacy body and exact actor to the atomic role writer', async () => {
    transactionalCreate.mockResolvedValueOnce({
      key: 'custom-sales',
      name: 'Sales',
      rank: 40,
      description: null,
      isCustom: true,
    });
    await expect(
      createCustomRole('org1', { sourceRoleKey: 'staff', name: 'Sales' }, 'actor1'),
    ).resolves.toMatchObject({ key: 'custom-sales' });
    expect(transactionalCreate).toHaveBeenLastCalledWith(
      { user: { supabaseId: 'actor1' }, tenantCtx: { tenantId: 'org1' } },
      { source: 'duplicate', sourceRoleKey: 'staff', name: 'Sales' },
    );
  });
  test('cannot infer actor authority from missing identity or a system flag', async () => {
    const previous = transactionalCreate.mock.calls.length;
    await expect(
      createCustomRole('org1', { sourceRoleKey: 'staff', name: 'Sales' }, null),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      createCustomRole('org1', { sourceRoleKey: 'staff', name: 'Sales' }, 'actor1', true),
    ).rejects.toMatchObject({ status: 403 });
    expect(transactionalCreate.mock.calls).toHaveLength(previous);
  });
  test('propagates fresh-policy rejection without performing legacy multiwrites', async () => {
    const before = JSON.stringify(db);
    transactionalCreate.mockRejectedValueOnce({
      status: 403,
      body: { message: 'Cannot grant beyond authority' },
    });
    await expect(
      createCustomRole('org1', { sourceRoleKey: 'manager', name: 'Escalated' }, 'actor1'),
    ).rejects.toMatchObject({ status: 403 });
    expect(JSON.stringify(db)).toBe(before);
  });
});

describe('deleteCustomRole — transactional writer admission', () => {
  test('does not infer a trusted actor from a missing HTTP identity', async () => {
    await expect(deleteCustomRole('org1', 'custom-senior-support')).rejects.toMatchObject({
      status: 403,
    });
  });
  test('rejects a cross-organization actor before reaching the writer', async () => {
    await expect(
      deleteCustomRole('org1', 'custom-senior-support', {
        user: { supabaseId: 'actor' },
        tenantCtx: { tenantId: 'org2' },
      } as App.Locals),
    ).rejects.toMatchObject({ status: 403 });
  });
  test('delegates the exact authenticated org actor to the shared atomic writer', async () => {
    const locals = { user: { supabaseId: 'actor' }, tenantCtx: { tenantId: 'org1' } } as App.Locals;
    await deleteCustomRole('org1', 'custom-senior-support', locals);
    expect(policyDelete).toHaveBeenCalledWith(locals, 'custom-senior-support');
  });
});

describe('Capabilities.explicitView — override rows only, no parent fallback', () => {
  const row = (role_key: string, can_view: boolean) => ({
    role_key,
    module: 'page:k3x9q2',
    can_view,
    can_create: false,
    can_edit: false,
    can_delete: false,
    can_export: false,
    can_manage: false,
  });
  test('no row -> undefined', () => {
    expect(buildCapabilities(['staff'], []).explicitView('page:k3x9q2')).toBeUndefined();
  });
  test('a can_view:false row -> false', () => {
    expect(buildCapabilities(['viewer'], [row('viewer', false)]).explicitView('page:k3x9q2')).toBe(
      false,
    );
  });
  test('two roles, one granting -> true', () => {
    const caps = buildCapabilities(['viewer', 'staff'], [row('viewer', false), row('staff', true)]);
    expect(caps.explicitView('page:k3x9q2')).toBe(true);
  });
  test('a row for a role the member lacks is ignored', () => {
    expect(
      buildCapabilities(['staff'], [row('viewer', false)]).explicitView('page:k3x9q2'),
    ).toBeUndefined();
  });
});

describe('stock corrections admission (spec 124)', () => {
  test('exempts only the exact preview and apply POST paths from the stock prefix gate', () => {
    expect(apiWriteCapability('/api/stock/corrections/preview', 'POST')).toBeNull();
    expect(apiWriteCapability('/api/stock/corrections', 'POST')).toBeNull();
    // Near-prefix paths and other methods keep their gates.
    expect(apiWriteCapability('/api/stock/corrections/preview/x', 'POST')).toMatchObject({
      module: 'stock',
    });
    expect(apiWriteCapability('/api/stock/corrections/abc', 'POST')).toMatchObject({
      module: 'stock',
    });
    expect(apiWriteCapability('/api/stock/corrections', 'DELETE')).toMatchObject({
      module: 'stock',
    });
    expect(apiWriteCapability('/api/stock/entries', 'POST')).toMatchObject({ module: 'stock' });
    // Resolving missing stock: a person who only completes appointments is refused.
    expect(apiWriteCapability('/api/stock/shortages/abc', 'POST')).toEqual({
      module: 'stock',
      action: 'edit',
    });
    // Status GET: no central stock:view (service-level pos OR stock view); siblings keep the gate.
    expect(apiReadCapability('/api/stock/corrections')).toBeNull();
    expect(apiReadCapability('/api/stock/corrections/preview')).toMatchObject({ module: 'stock' });
    expect(apiReadCapability('/api/stock/entries')).toMatchObject({ module: 'stock' });
  });
});

describe('exact organization identity PATCH capability', () => {
  test('requires settings manage only for both exact PATCH writers and preserves read/near-path mappings', async () => {
    const { apiWriteCapability } = await import('./rbac.service');
    for (const path of ['/api/organizations/branding', '/api/tenants/me']) {
      expect(apiWriteCapability(path, 'PATCH')).toEqual({ module: 'settings', action: 'manage' });
      expect(apiWriteCapability(path, 'GET')).toBeNull();
      for (const near of [path + '/', path + '/other', path + '-other'])
        expect(apiWriteCapability(near, 'PATCH')).not.toEqual({
          module: 'settings',
          action: 'manage',
        });
      for (const method of ['POST', 'PUT', 'DELETE'])
        expect(apiWriteCapability(path, method)).not.toEqual({
          module: 'settings',
          action: 'manage',
        });
    }
  });
});
