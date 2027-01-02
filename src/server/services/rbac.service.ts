import { error } from '@sveltejs/kit';
import {
  currentEffectiveAuthority,
  narrowAdmittedCapabilities,
  currentRequestCapabilities,
} from '$server/auth/effective-authority';
import { HOME_PATH } from '$lib/access/denied-page';
import { refuseView } from '$server/auth/refuse-view';
import { z } from 'zod';
import { cached, keys, invalidateTags, tags } from '@minion-stack/cache';
import { supabaseAdmin } from '$server/supabase';
import { loadOrganizationRolePolicy, type OrganizationRoleModel } from './organization-role-policy';
import {
  MODULE_SUBRESOURCES,
  RBAC_BUSINESS_MODULES,
  ALL_SUBRESOURCES,
  FIELD_LEVEL_MODULES,
  SENSITIVE_FIELD_LEVEL,
  MODULE_LABELS,
  type SubResource,
} from '$lib/permissions';

/**
 * RBAC capability engine (ERPNext-inspired) — the single source of truth for
 * "which org role can do what to which module", consulted by the API endpoints
 * and the agent's data tools so authorization lives in ONE place.
 *
 * Model:
 *  - permission_roles  — global role catalog (owner > admin > manager > staff > viewer).
 *  - member_roles      — per-org, per-profile assignments (multi-role).
 *  - permission_rules  — per-ORG capability OVERRIDES (role×module×action).
 *  - DEFAULT_MATRIX    — global defaults (here, in code). Effective cap for a
 *    (role, module, action) = the org override row if present, else this default.
 *
 * A member's effective capability = OR across all their assigned roles. The agent
 * inherits the signed-in user's capabilities — it can never do more than the user.
 *
 * Relationship to the legacy `permissions.service.ts` / `$lib/permissions`: that
 * system gates PLATFORM nav (agents/sessions/channels/settings/users…) off
 * profiles.role and is unchanged for now. THIS engine adds BUSINESS-DATA gating
 * (crm/finance/sales/scheduling/support/projects/memberships/comms), which was
 * previously ungated. Phase 2 unifies the two behind this engine.
 *
 * Later phases refine, not replace, this interface: record-level scoping (ERPNext
 * "User Permissions" / if-owner) via per-user RLS predicates, and field-level
 * gating (permission levels) via tiered DB roles — a granted capability stays the
 * same boolean; those layers narrow which rows/columns it reaches.
 */

export const MODULES = [
  'overview',
  // business data
  'crm',
  'finance',
  'sales',
  'scheduling',
  'support',
  'projects',
  'memberships',
  'comms',
  'brains',
  'stock',
  'ads',
  'pos',
  'pulse',
  // platform / admin
  'agents',
  'channels',
  'flows',
  'marketplace',
  'reliability',
  'workspace',
  'settings',
  'users',
  'roles',
  'tools',
] as const;
export type Module = (typeof MODULES)[number];

export const ACTIONS = ['view', 'create', 'edit', 'delete', 'export', 'manage'] as const;
export type PermAction = (typeof ACTIONS)[number];
export type ActionSet = Record<PermAction, boolean>;

export { MODULE_LABELS };

/** Modules that hold business data (vs platform/admin config). */
export const BUSINESS_MODULES: readonly Module[] = RBAC_BUSINESS_MODULES;
const ADMIN_MODULES: readonly Module[] = [
  'agents',
  'channels',
  'flows',
  'marketplace',
  'reliability',
  'workspace',
  'settings',
  'users',
  'tools',
];

const NONE: ActionSet = {
  view: false,
  create: false,
  edit: false,
  delete: false,
  export: false,
  manage: false,
};
const set = (a: Partial<ActionSet>): ActionSet => ({ ...NONE, ...a });
const ALL: ActionSet = {
  view: true,
  create: true,
  edit: true,
  delete: true,
  export: true,
  manage: true,
};
const RWXE = set({ view: true, create: true, edit: true, export: true });
// pos: manager gets `manage` too (register/session close), unlike other business modules.
const RWXEM = set({ view: true, create: true, edit: true, export: true, manage: true });
const RWX = set({ view: true, create: true, edit: true });
const VIEW = set({ view: true });

/**
 * Enforce the action-dependency invariant: every action (create/edit/delete/
 * export/manage) requires `view`. So if `view` is off, nothing else can be on.
 * Applied server-side on every override write so a hand-crafted POST can't store
 * an impossible cell (create without view); the UI mirrors it for the cascade.
 */
export function normalizeViewDependency(caps: ActionSet): ActionSet {
  return caps.view ? caps : { ...NONE };
}

/**
 * Global default capabilities per role per module. Org overrides take precedence
 * per (role, module). Unknown roles/modules default to NONE (fail-closed).
 */
export function defaultCaps(roleKey: string, module: Module): ActionSet {
  if (module === 'overview') return VIEW; // everyone sees the dashboard
  switch (roleKey) {
    case 'owner':
    case 'admin':
      return ALL;
    case 'manager':
      if (module === 'pos') return RWXEM; // full business data + manage (register/session close)
      if (BUSINESS_MODULES.includes(module)) return RWXE; // full business data, no delete/manage
      if (ADMIN_MODULES.includes(module)) return VIEW;
      return NONE;
    case 'staff':
      if (['crm', 'scheduling', 'support', 'comms', 'pos', 'stock'].includes(module)) return RWX;
      if (['finance', 'sales', 'projects', 'memberships'].includes(module)) return VIEW;
      return NONE;
    case 'viewer':
      if (BUSINESS_MODULES.includes(module)) return VIEW;
      return NONE;
    default:
      return NONE;
  }
}

/** Map a legacy organization_members.role to a role key (back-compat fallback). */
export function legacyRoleKey(role: string | null | undefined): string {
  if (role === 'owner') return 'owner';
  if (role === 'admin') return 'admin';
  if (role === 'member') return 'manager'; // matches the migration backfill
  return 'viewer';
}

export interface Capabilities {
  roles: string[];
  /**
   * Effective permission for a module+action across all of the member's roles.
   * Accepts a dotted sub-resource key (e.g. `crm.insights`) which inherits its
   * parent module's caps unless an explicit override exists.
   */
  can(module: Module | string, action: PermAction): boolean;
  /** True if the member can read ANY business module — the bar for analytics SQL. */
  canRunAnalytics(): boolean;
  /** Modules the member can at least view. */
  visibleModules(): Module[];
  /**
   * Record-level (if-owner) scope for a module: true when the member can view it
   * but EVERY role granting that view restricts to owned records — so reads must
   * be filtered to `owner_id = current profile`. False when any role grants
   * un-restricted view (least-restrictive wins) or when they can't view at all.
   */
  ownerScoped(module: Module | string): boolean;
  /**
   * Field-level (ERPNext permission level): the max sensitivity tier the member
   * may read on a module = MAX across their roles (least-restrictive). Compare
   * with SENSITIVE_FIELD_LEVEL to decide whether to mask PII / cost / margin.
   */
  fieldLevel(module: Module | string): number;
  /**
   * Explicit override only — `can()` falls back to the parent module, which is
   * wrong for `nav.*` link keys (spec 037). `undefined` = no override row under
   * any of the member's roles; otherwise true when any such row has `can_view`.
   */
  explicitView(key: string): boolean | undefined;
}

export interface CapabilityOverrideRow {
  role_key: string;
  module: string;
  can_view: boolean;
  can_create: boolean;
  can_edit: boolean;
  can_delete: boolean;
  can_export: boolean;
  can_manage: boolean;
  if_owner?: boolean;
  field_level?: number;
}

/**
 * Default field-level for a role on a module: 1 (full visibility) for every role
 * on modules that HAVE a sensitive tier, else 0. So masking is opt-in — an org
 * lowers a role to 0 to hide PII / cost / margin; nobody loses access by default.
 */
export function defaultFieldLevel(module: string): number {
  return module in FIELD_LEVEL_MODULES ? SENSITIVE_FIELD_LEVEL : 0;
}

export function buildCapabilities(
  roles: string[],
  overrides: CapabilityOverrideRow[],
): Capabilities {
  const ovr = new Map<string, ActionSet>();
  const ifOwner = new Map<string, boolean>();
  const fieldLvl = new Map<string, number>();
  for (const r of overrides) {
    ovr.set(`${r.role_key}:${r.module}`, {
      view: r.can_view,
      create: r.can_create,
      edit: r.can_edit,
      delete: r.can_delete,
      export: r.can_export,
      manage: r.can_manage,
    });
    if (r.if_owner) ifOwner.set(`${r.role_key}:${r.module}`, true);
    if (typeof r.field_level === 'number') fieldLvl.set(`${r.role_key}:${r.module}`, r.field_level);
  }
  // A dotted sub-resource key (`crm.insights`) with no explicit override inherits
  // its parent module's effective caps (override-or-default), recursively.
  const effective = (roleKey: string, mod: string): ActionSet => {
    const o = ovr.get(`${roleKey}:${mod}`);
    if (o) return o;
    const dot = mod.indexOf('.');
    if (dot > 0) return effective(roleKey, mod.slice(0, dot));
    return defaultCaps(roleKey, mod as Module);
  };
  // Owner-scope inherits parent module for sub-keys (same as caps).
  const roleIfOwner = (roleKey: string, mod: string): boolean => {
    if (ifOwner.has(`${roleKey}:${mod}`)) return true;
    const dot = mod.indexOf('.');
    return dot > 0 ? roleIfOwner(roleKey, mod.slice(0, dot)) : false;
  };

  const can = (module: string, action: PermAction): boolean =>
    roles.some((rk) => effective(rk, module)[action]);

  // Scoped when viewable AND no role grants un-restricted view (least-restrictive
  // wins: a single full-access role lifts the restriction).
  const ownerScoped = (module: string): boolean =>
    can(module, 'view') &&
    !roles.some((rk) => effective(rk, module).view && !roleIfOwner(rk, module));

  // Field level inherits parent for sub-keys; MAX across roles (least-restrictive).
  const roleFieldLevel = (roleKey: string, mod: string): number => {
    const o = fieldLvl.get(`${roleKey}:${mod}`);
    if (o !== undefined) return o;
    const dot = mod.indexOf('.');
    return dot > 0 ? roleFieldLevel(roleKey, mod.slice(0, dot)) : defaultFieldLevel(mod);
  };
  const fieldLevel = (module: string): number =>
    roles.reduce((max, rk) => Math.max(max, roleFieldLevel(rk, module)), 0);

  return {
    roles,
    can,
    canRunAnalytics: () => BUSINESS_MODULES.some((m) => can(m, 'view')),
    visibleModules: () => MODULES.filter((m) => can(m, 'view')),
    ownerScoped,
    fieldLevel,
    explicitView: (key) =>
      // Stored rules for Home have no effect: it is everyone's fallback page.
      key !== `page:${HOME_PATH}` && roles.some((rk) => ovr.has(`${rk}:${key}`))
        ? roles.some((rk) => ovr.get(`${rk}:${key}`)?.view === true)
        : undefined,
  };
}

/**
 * Resolve a member's effective capabilities in an org. Reads role assignments
 * (member_roles, falling back to organization_members for un-backfilled rows) and
 * any per-org overrides via the service-role client. The caller must already be
 * authorized + org-scoped upstream (resolveAssistantPrincipal does this).
 */
function rbacCacheTags(orgId: string) {
  return tags.tenantDomain(orgId, 'rbac');
}
/** Bust cached role/rule resolution — call after ANY member-role or permission-rule write. */
export function invalidateRbac(orgId: string) {
  return invalidateTags([...rbacCacheTags(orgId)]);
}

/**
 * Flat `module:action` capability keys a profile holds in an org — the basis
 * for inbox role-scope resolution (a `scope: role` notification is visible to
 * any holder of `row.capability` in that org; see `inbox.service.ts`
 * `listFeed`). Reuses `resolveCapabilities`'s cached role/override rows.
 */
export async function listOrgCapabilityKeys(orgId: string, profileId: string): Promise<string[]> {
  const caps = await resolveCapabilities(orgId, profileId);
  const out: string[] = [];
  for (const module of MODULES) {
    for (const action of ACTIONS) {
      if (caps.can(module, action)) out.push(`${module}:${action}`);
    }
  }
  return out;
}

export async function resolveCapabilities(orgId: string, profileId: string): Promise<Capabilities> {
  const effective = currentEffectiveAuthority(orgId, profileId);
  if (effective) return effective.capabilities;
  const freshRequest = currentRequestCapabilities(orgId, profileId);
  if (freshRequest) return freshRequest;
  // Capabilities is a bundle of closures, so the cache holds the raw rows
  // (roles + override rules) and rebuilds. Cuts 2-3 PostgREST calls per call
  // site; resolveCapabilities runs 3x+ per navigation (permissions load,
  // owner-scope, field-level).
  const { roles, rules } = await cached(
    keys.hub('rbac-caps', { t: orgId, u: profileId }),
    { ttl: '2m', swr: '30s', tags: [...rbacCacheTags(orgId)] },
    () => loadCapabilityRows(orgId, profileId),
  );
  return buildCapabilities(roles, rules);
}

/** Canonical member-role selection shared by cached and fresh authority paths. */
export function resolveMemberRoleKeys(
  assignedRoleKeys: readonly string[],
  legacyMembershipRole: string | null | undefined,
  roleModel: OrganizationRoleModel = 'legacy',
  localRoleKeys: readonly string[] = [],
): string[] {
  const explicit = [...new Set(assignedRoleKeys)];
  if (roleModel !== 'legacy' && roleModel !== 'organization') return [];
  if (roleModel === 'organization')
    return explicit.filter((key) => key.startsWith('custom-') && localRoleKeys.includes(key));
  return explicit.length > 0 ? explicit : [legacyRoleKey(legacyMembershipRole)];
}

async function loadCapabilityRows(
  orgId: string,
  profileId: string,
): Promise<{ roles: string[]; rules: CapabilityOverrideRow[] }> {
  const admin = supabaseAdmin();
  const policy = await loadOrganizationRolePolicy(orgId);

  const memberRolesResult = await admin
    .from('member_roles')
    .select('role_key')
    .eq('org_id', orgId)
    .eq('profile_id', profileId);
  if (memberRolesResult.error) {
    throw new Error('Failed to resolve member role assignments', {
      cause: memberRolesResult.error,
    });
  }
  const assignedRoles = ((memberRolesResult.data ?? []) as Array<{ role_key: string }>).map(
    (r) => r.role_key,
  );
  let roles = assignedRoles;
  if (policy.roleModel === 'organization') {
    const [catalog, membership] = await Promise.all([
      listOrgRoles(orgId),
      admin
        .from('organization_members')
        .select('role')
        .eq('organization_id', orgId)
        .eq('profile_id', profileId)
        .maybeSingle(),
    ]);
    if (membership.error) throw new Error('Failed to resolve organization membership');
    roles = membership.data
      ? resolveMemberRoleKeys(
          assignedRoles,
          null,
          'organization',
          catalog.map((r) => r.key),
        )
      : [];
  }

  if (roles.length === 0 && policy.roleModel === 'legacy') {
    const legacyMembershipResult = await admin
      .from('organization_members')
      .select('role')
      .eq('organization_id', orgId)
      .eq('profile_id', profileId)
      .maybeSingle();
    if (legacyMembershipResult.error) {
      throw new Error('Failed to resolve legacy organization membership', {
        cause: legacyMembershipResult.error,
      });
    }
    const legacyMembership = legacyMembershipResult.data as { role: string | null } | null;
    // A present legacy row with a null/unknown role intentionally keeps the
    // historical least-privilege viewer fallback. No membership row is not a
    // role assignment and must remain an empty authority set.
    roles = legacyMembership ? resolveMemberRoleKeys(assignedRoles, legacyMembership.role) : [];
  }

  if (roles.length === 0) return { roles: [], rules: [] };

  const permissionRulesResult = await admin
    .from('permission_rules')
    .select(
      'role_key, module, can_view, can_create, can_edit, can_delete, can_export, can_manage, if_owner, field_level',
    )
    .eq('org_id', orgId)
    .in('role_key', roles);
  if (permissionRulesResult.error) {
    throw new Error('Failed to resolve role permission rules', {
      cause: permissionRulesResult.error,
    });
  }

  return { roles, rules: (permissionRulesResult.data ?? []) as CapabilityOverrideRow[] };
}

/**
 * The acting user's effective field level on a module (PII / cost / margin
 * gating). Platform admins always see everything. Pair with SENSITIVE_FIELD_LEVEL
 * in the owning service: `level < SENSITIVE_FIELD_LEVEL` → mask the sensitive
 * fields.
 */
export async function resolveFieldLevel(locals: App.Locals, module: Module): Promise<number> {
  const user = locals.user;
  if (!user) return 0;
  if (user.role === 'admin') return Number.MAX_SAFE_INTEGER;
  if (!locals.tenantCtx || !user.supabaseId) return defaultFieldLevel(module);
  const caps = await resolveCapabilities(locals.tenantCtx.tenantId, user.supabaseId);
  return caps.fieldLevel(module);
}

/** True when the acting user may NOT read the module's sensitive fields. */
export async function shouldMaskSensitive(locals: App.Locals, module: Module): Promise<boolean> {
  return (await resolveFieldLevel(locals, module)) < SENSITIVE_FIELD_LEVEL;
}

/**
 * Modules that support record-level (if-owner) scoping, mapped to the owner
 * column on their primary table. Only these can be owner-restricted (the matrix
 * toggle is hidden for the rest); enforcement happens in the owning service.
 */
export const OWNER_SCOPABLE_MODULES: Partial<Record<Module, string>> = {
  crm: 'owner_id',
  sales: 'owner_id',
  support: 'owner_id',
};

/**
 * Resolve whether the acting user is owner-scoped on a module (and on what
 * column). Returns `{ scoped, column, profileId }` — `scoped:false` means full
 * org visibility. Platform admins are never owner-scoped.
 */
export async function resolveOwnerScope(
  locals: App.Locals,
  module: Module,
): Promise<{ scoped: boolean; column: string | null; profileId: string | null }> {
  const column = OWNER_SCOPABLE_MODULES[module] ?? null;
  const user = locals.user;
  if (!column || !user || user.role === 'admin' || !user.supabaseId || !locals.tenantCtx) {
    return { scoped: false, column, profileId: user?.supabaseId ?? null };
  }
  const caps = await resolveCapabilities(locals.tenantCtx.tenantId, user.supabaseId);
  return { scoped: caps.ownerScoped(module), column, profileId: user.supabaseId };
}

/**
 * Convenience for service callers: the profile id to filter records by for
 * record-level scoping, or `undefined` for full org visibility. Pass straight
 * into a service's `ownerId` param.
 */
export async function ownerFilter(locals: App.Locals, module: Module): Promise<string | undefined> {
  const { scoped, profileId } = await resolveOwnerScope(locals, module);
  return scoped && profileId ? profileId : undefined;
}

// ── Role Permission Manager (settings/roles) ────────────────────────────────

export interface SubResourceCaps {
  revision: string;
  key: string;
  label: string;
  caps: ActionSet;
  /** True when this org stored an override for (role, sub-resource); else inherited from parent. */
  overridden: boolean;
}
export interface RoleModuleCaps {
  revision: string;
  module: Module;
  label: string;
  caps: ActionSet;
  /** True when this org has a stored override for (role, module) — else it's the code default. */
  overridden: boolean;
  /** Gateable subpages nested under this module (expandable rows in the UI). */
  subResources: SubResourceCaps[];
  /** Record-level (if-owner) restriction active for this role×module. */
  ifOwner: boolean;
  /** Whether this module supports owner scoping at all (drives the UI toggle). */
  ownerScopable: boolean;
  /** Effective field level for this role×module (>= SENSITIVE_FIELD_LEVEL = sees sensitive). */
  fieldLevel: number;
  /** Whether this module has a sensitive field tier (drives the UI toggle). */
  fieldScopable: boolean;
}
export interface RbacRoleView {
  key: string;
  name: string;
  rank: number;
  description: string | null;
  isSystem: boolean;
  memberCount: number;
  modules: RoleModuleCaps[];
}

/**
 * Full role catalog with each role's effective (default ⊕ org-override) capability
 * matrix and member count for one org — powers the settings/roles UI.
 */
export async function listRbacRoles(orgId: string): Promise<RbacRoleView[]> {
  // Lazy import avoids a static cycle: the shared policy projection reuses
  // buildCapabilities, and both editors must receive the identical revision.
  const { listRoleAccessMatrix } = await import('./section-access.service');
  return listRoleAccessMatrix(orgId);
}

export const SYSTEM_ROLE_KEYS = ['owner', 'admin', 'manager', 'staff', 'viewer'] as const;
export function isRoleKey(x: unknown): x is string {
  return typeof x === 'string' && (SYSTEM_ROLE_KEYS as readonly string[]).includes(x);
}

/**
 * Role keys grantable through a join link or a join-request approval —
 * every system role except `owner` (owners are only provisioned at org
 * creation, never via a self-serve invite or an admin's approval click).
 */
export const JOINABLE_ROLE_KEY = z.enum(['admin', 'manager', 'staff', 'viewer']);

export interface RoleCatalogEntry {
  key: string;
  name: string;
  rank: number;
  description: string | null;
  isCustom?: boolean;
}

interface OrgRoleRow {
  key: string;
  name: string;
  rank: number;
  source_role_key: string | null;
}

/** This org's custom roles (org_roles), highest rank first. */
async function listOrgRoles(orgId: string): Promise<OrgRoleRow[]> {
  const { data, error: queryError } = await supabaseAdmin()
    .from('org_roles')
    .select('key, name, rank, source_role_key')
    .eq('org_id', orgId)
    .order('rank', { ascending: false });
  if (queryError) throw new Error('Organization role catalog unavailable', { cause: queryError });
  return (data ?? []) as OrgRoleRow[];
}

/**
 * The role catalog for one org (for assignment dropdowns): the 5 system roles
 * unioned with the org's custom roles, highest rank first.
 */
export async function listRoleCatalog(orgId: string): Promise<RoleCatalogEntry[]> {
  const [policy, { data: sys, error: catalogError }, custom] = await Promise.all([
    loadOrganizationRolePolicy(orgId),
    supabaseAdmin().from('permission_roles').select('key, name, rank, description'),
    listOrgRoles(orgId),
  ]);
  if (catalogError) throw new Error('System role catalog unavailable', { cause: catalogError });
  const entries: RoleCatalogEntry[] = [
    ...(policy.roleModel === 'legacy' ? ((sys ?? []) as RoleCatalogEntry[]) : []),
    ...custom.map((c) => ({
      key: c.key,
      name: c.name,
      rank: c.rank,
      description: null,
      isCustom: true,
    })),
  ];
  return entries.sort((a, b) => b.rank - a.rank);
}

/** A role key assignable in this org: a system role, or a custom role that org created. */
export async function isAssignableRoleKey(orgId: string, key: unknown): Promise<boolean> {
  const policy = await loadOrganizationRolePolicy(orgId);
  if (isRoleKey(key)) return policy.roleModel === 'legacy';
  if (typeof key !== 'string') return false;
  const { data } = await supabaseAdmin()
    .from('org_roles')
    .select('key')
    .eq('org_id', orgId)
    .eq('key', key)
    .maybeSingle();
  return !!data;
}

/** Compatibility adapter: all role creation uses the authenticated transactional writer. */
export async function createCustomRole(
  orgId: string,
  params: { sourceRoleKey: string; name: string },
  createdBy: string | null = null,
  system = false,
): Promise<RoleCatalogEntry> {
  if (!createdBy || system) throw error(403, 'Authenticated role creator required');
  const { createOrganizationRole } = await import('./organization-role-admin.service');
  return createOrganizationRole(
    { user: { supabaseId: createdBy }, tenantCtx: { tenantId: orgId } } as App.Locals,
    { source: 'duplicate', sourceRoleKey: params.sourceRoleKey, name: params.name },
  );
}

/**
 * Delete a custom role. Refuses (409) while any `member_roles` row in this org
 * still references it — unassign members first. 404s for a key this org never
 * created (including system role keys, which are never deletable).
 */
export async function deleteCustomRole(
  orgId: string,
  key: string,
  locals?: App.Locals,
): Promise<void> {
  if (!locals?.user?.supabaseId || locals.tenantCtx?.tenantId !== orgId)
    throw error(403, 'Authenticated organization actor required');
  const { deleteRoleAccessCatalog } = await import('./section-access.service');
  await deleteRoleAccessCatalog(locals, key);
}

/**
 * Each member's primary (highest-rank) role in an org → { profileId: roleKey }.
 * Used to show one role per user in the Team table.
 */
export async function getOrgMemberRoles(orgId: string): Promise<Map<string, string>> {
  const { data } = await supabaseAdmin()
    .from('member_roles')
    .select('profile_id, role_key')
    .eq('org_id', orgId);
  const rank = new Map<string, number>(
    SYSTEM_ROLE_KEYS.map((k, i) => [k, SYSTEM_ROLE_KEYS.length - i]),
  );
  const out = new Map<string, string>();
  for (const r of (data ?? []) as Array<{ profile_id: string; role_key: string }>) {
    const cur = out.get(r.profile_id);
    if (!cur || (rank.get(r.role_key) ?? 0) > (rank.get(cur) ?? 0))
      out.set(r.profile_id, r.role_key);
  }
  return out;
}

/**
 * Set a member's role in an org to exactly `roleKey` (single-role via the UI;
 * replaces any existing assignments for that member in that org).
 */
export async function setMemberRole(
  orgId: string,
  profileId: string,
  roleKey: string,
  grantedBy: string | null = null,
  system = false,
): Promise<void> {
  const { mutateOrganizationMemberRoles } = await import('./organization-role-admin.service');
  await mutateOrganizationMemberRoles(
    orgId,
    profileId,
    { mode: 'replace', roleKey },
    grantedBy,
    system,
  );
}

/**
 * All roles per member in an org → { profileId: roleKey[] }. Powers the Team
 * page's multi-role chip UI (getOrgMemberRoles above stays as the primary-role
 * lookup other callers may still want).
 */
export async function getOrgMemberRolesAll(orgId: string): Promise<Map<string, string[]>> {
  const { data } = await supabaseAdmin()
    .from('member_roles')
    .select('profile_id, role_key')
    .eq('org_id', orgId);
  const out = new Map<string, string[]>();
  for (const r of (data ?? []) as Array<{ profile_id: string; role_key: string }>) {
    const list = out.get(r.profile_id);
    if (list) list.push(r.role_key);
    else out.set(r.profile_id, [r.role_key]);
  }
  return out;
}

/**
 * Add one role to a member without disturbing their other roles (multi-role
 * assignment). No-ops if they already hold it (PK is org_id+profile_id+role_key).
 */
export async function addMemberRole(
  orgId: string,
  profileId: string,
  roleKey: string,
  grantedBy: string | null = null,
  system = false,
): Promise<void> {
  const { mutateOrganizationMemberRoles } = await import('./organization-role-admin.service');
  await mutateOrganizationMemberRoles(
    orgId,
    profileId,
    { mode: 'add', roleKey },
    grantedBy,
    system,
  );
}

/**
 * Remove one role from a member (multi-role assignment). Refuses to strip the
 * `owner` role from an org's last remaining owner — every org must keep at
 * least one owner.
 */
export async function removeMemberRole(
  orgId: string,
  profileId: string,
  roleKey: string,
  callerProfileId: string | null = null,
): Promise<void> {
  const { mutateOrganizationMemberRoles } = await import('./organization-role-admin.service');
  await mutateOrganizationMemberRoles(
    orgId,
    profileId,
    { mode: 'remove', roleKey },
    callerProfileId,
  );
}

/**
 * Upsert a per-org capability override for (role, module-or-subresource). `module`
 * may be a top-level Module or a dotted sub-resource key (`crm.insights`). Caps are
 * normalized to the view-dependency invariant before storage.
 */
export async function setRoleOverride(
  orgId: string,
  roleKey: string,
  module: string,
  caps: ActionSet,
  ifOwner = false,
  fieldLevel?: number,
): Promise<void> {
  if ((await loadOrganizationRolePolicy(orgId)).roleModel === 'organization')
    throw error(403, 'Use authenticated organization permission editing');
  const admin = supabaseAdmin();
  const c = normalizeViewDependency(caps);
  await admin.from('permission_rules').upsert(
    {
      org_id: orgId,
      role_key: roleKey,
      module,
      can_view: c.view,
      can_create: c.create,
      can_edit: c.edit,
      can_delete: c.delete,
      can_export: c.export,
      can_manage: c.manage,
      // Owner-scoping only applies where there's an owner column; ignore the
      // flag for unsupported modules + sub-resources so it can't be set there.
      if_owner: ifOwner && module in OWNER_SCOPABLE_MODULES,
      // Field level only meaningful where the module has a sensitive tier;
      // default (full visibility) elsewhere. Omitted → preserve default.
      field_level: module in FIELD_LEVEL_MODULES ? (fieldLevel ?? defaultFieldLevel(module)) : 0,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'org_id,role_key,module' },
  );
  await invalidateRbac(orgId);
}

/** Remove a per-org override so (role, module-or-subresource) reverts to default/inherited. */
export async function clearRoleOverride(
  orgId: string,
  roleKey: string,
  module: string,
): Promise<void> {
  if ((await loadOrganizationRolePolicy(orgId)).roleModel === 'organization')
    throw error(403, 'Use authenticated organization permission editing');
  const admin = supabaseAdmin();
  await admin
    .from('permission_rules')
    .delete()
    .eq('org_id', orgId)
    .eq('role_key', roleKey)
    .eq('module', module);
  await invalidateRbac(orgId);
}

export function isModule(x: unknown): x is Module {
  return typeof x === 'string' && (MODULES as readonly string[]).includes(x);
}

const SUBRESOURCE_KEYS = new Set(ALL_SUBRESOURCES.map((s) => s.key));
/** True for a top-level Module OR a registered sub-resource key (`crm.insights`). */
export function isModuleOrSub(x: unknown): x is string {
  return isModule(x) || (typeof x === 'string' && SUBRESOURCE_KEYS.has(x));
}

/**
 * Non-throwing capability check (boolean) — for the central API write guard in
 * hooks, which returns a 403 Response rather than throwing a SvelteKit error.
 * Platform admins (profiles.role='admin', incl. dev AUTH_DISABLED) always pass;
 * an unauthenticated / org-less / no-supabaseId caller is denied (false).
 */
export async function hasOrgCapability(
  locals: App.Locals,
  module: Module,
  action: PermAction,
): Promise<boolean> {
  const user = locals.user;
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (!locals.tenantCtx || !user.supabaseId) return false;
  const caps = await resolveCapabilities(locals.tenantCtx.tenantId, user.supabaseId);
  return caps.can(module, action);
}

/**
 * Map an /api/<module>/* write request to the (module, action) capability it
 * requires, or `null` if the path isn't a gated business/config write. Single
 * source of truth for the central hooks guard.
 *
 * Method→action: DELETE→delete, POST collection creation→create, other
 * mutations→edit; the org-config surfaces
 * (modules + per-org plugin toggles) require `settings:manage`. Reads (GET/HEAD)
 * are NOT gated here — pages gate their own view access; this tranche closes the
 * write holes. Query endpoints that use POST for a read body are explicitly
 * mapped to `view`. `/api/scheduling/public/*` (anonymous booking) is excluded.
 */
const API_WRITE_PREFIXES: ReadonlyArray<readonly [string, Module]> = [
  ['/api/builder/agent-skills', 'agents'],
  ['/api/builder/agents', 'agents'],
  ['/api/builder/skills', 'agents'],
  ['/api/builder/tools', 'tools'],
  // /api/attachments and /api/files are deliberately absent: attachments cut
  // across modules, so their routes gate on the LINKED OBJECT's module via
  // ATTACHMENT_OBJECT_MODULE (attachments.service) + hasOrgCapability.
  ['/api/crm', 'crm'],
  ['/api/roles', 'roles'],
  // Deliberately NOT the whole /api/messages prefix — /api/messages/ingest is
  // the gateway's server-token ingest path and must stay capability-free.
  ['/api/messages/send', 'crm'],
  ['/api/finances', 'finance'],
  ['/api/sales', 'sales'],
  ['/api/scheduling', 'scheduling'],
  ['/api/support', 'support'],
  ['/api/memberships', 'memberships'],
  ['/api/brains', 'brains'],
  ['/api/stock', 'stock'],
  ['/api/meta', 'ads'],
  ['/api/pos', 'pos'],
  ['/api/pulse', 'pulse'],
  // Automations. Org-shared rows, so any write needs the flows capability.
  ['/api/flows', 'flows'],
  ['/api/flow-groups', 'flows'],
  ['/api/projects', 'projects'],
  ['/api/project-tasks', 'projects'],
  ['/api/project-templates', 'projects'],
  ['/api/project-timesheets', 'projects'],
  ['/api/work', 'projects'],
  ['/api/workforce', 'projects'],
  ['/api/modules', 'settings'],
  // nav config (spec 037); GET resolve is a read and stays ungated
  ['/api/nav', 'settings'],
  ['/api/plugins', 'settings'],
  // Organization API keys (spec 121); the handlers also call requireOrgCapability.
  ['/api/settings/api-keys', 'settings'],
  // Record lock policy (spec 140); the services also require the owner role.
  ['/api/settings/record-locks', 'settings'],
  // Sandbox element writes are already `requireAdmin` at each handler; this
  // prefix is the central belt-and-suspenders if that is ever relaxed
  // (spec 010 D6 — a dedicated `sandbox` module comes with the non-POC slice).
  ['/api/sandbox', 'settings'],
  ['/api/custom-pages', 'settings'],
  // Join links/requests are team-membership actions (the same capability that
  // gates /settings/team, /users/join-requests and the member-role endpoints
  // below) — not a workspace/org-config write, so 'users' fits better than
  // 'settings'. See requireOrgCapability(locals, 'users', 'manage') at each
  // handler for the actual gate; this prefix is belt-and-suspenders (D4 fix).
  ['/api/join-links', 'users'],
  ['/api/join-requests', 'users'],
];
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// Registering the customer of a sale/booking — and the DNI/RUC lookup that
// fills the form — is till work, so a role that may CREATE in pos/scheduling
// passes these even when the org hides the CRM module from it. FACES
// 2026-09-30: `staff` had crm all-off + pos RWX, so every POS/appointment
// quick-add 403'd as "registry lookup failed" / "could not save the client".
// The lookups also accept crm:create (the contact-create form runs them
// before any record exists, so `edit` alone was too narrow).
const CUSTOMER_REGISTRATION_ALTERNATIVES: Partial<
  Record<string, ReadonlyArray<{ module: Module; action: PermAction }>>
> = {
  '/api/crm/parties': [
    { module: 'pos', action: 'create' },
    { module: 'scheduling', action: 'create' },
  ],
  '/api/crm/dni-lookup': [
    { module: 'crm', action: 'create' },
    { module: 'pos', action: 'create' },
    { module: 'scheduling', action: 'create' },
  ],
  '/api/crm/ruc-lookup': [
    { module: 'crm', action: 'create' },
    { module: 'pos', action: 'create' },
    { module: 'scheduling', action: 'create' },
  ],
};
const READ_POST_ENDPOINTS: ReadonlyArray<readonly [RegExp, Module]> = [
  [/^\/api\/brains\/[^/]+\/search$/, 'brains'],
];
const CREATE_COLLECTION_ENDPOINTS = new Set([
  '/api/roles',
  '/api/builder/agents',
  '/api/builder/skills',
  '/api/builder/tools',
  '/api/crm/parties',
  // Opening an instalment plan moves no money — each instalment is a
  // fully-paid ticket of its own — so it is ordinary `create` work, which is
  // also the capability the UI gates its "Open plan" control on. Without this
  // the POST fell through to `edit` and a role split between the two would see
  // an enabled button and take a 403.
  '/api/pos/plans',
  // A ticket is a new sale record, not an edit of one — matches the explicit
  // `requireOrgCapability(locals, 'pos', 'create')` the route handler itself
  // requires (src/routes/api/pos/tickets/+server.ts).
  '/api/pos/tickets',
  // Booking an appointment from the POS calendar is `create` work for a
  // cashier (the page itself is gated `pos:create`) — see
  // src/routes/api/pos/appointments/+server.ts.
  '/api/pos/appointments',
  '/api/flows',
  '/api/flow-groups',
]);

/** Authenticated observations concern only the current actor; route enforces CoreCtx/origin. */
export function isSelfOnlyObservation(path: string, method: string): boolean {
  return path === '/api/assistant/decision-events' && method === 'POST';
}

/** Module admission for direct data reads, sharing the write route registry. */
export function apiReadCapability(pathname: string): {
  module: Module;
  action: PermAction;
  anyOf?: ReadonlyArray<{ module: Module; action: PermAction }>;
} | null {
  if (
    pathname.startsWith('/api/scheduling/public/') ||
    pathname === '/api/nav/resolve' ||
    pathname === '/api/modules' ||
    pathname === '/api/plugins/ui-list'
  )
    return null;
  // Known-key correction status: the service itself admits pos:view OR stock:view (a POS-only
  // operator recovering a stockless swap needs no stock access) and answers uniformly otherwise.
  if (pathname === '/api/stock/corrections') return null;
  // Flow reads stay as before this write gate: session bootstrap lists active flows for every
  // signed-in member, including roles without `flows:view`.
  if (/^\/api\/flow(s|-groups)(\/|$)/.test(pathname)) return null;
  if (pathname === '/api/nav/access' || pathname === '/api/roles/overrides')
    return { module: 'roles', action: 'edit' };
  // Parties are shared customer/supplier records, used outside CRM too.
  if (pathname === '/api/crm/parties' || /^\/api\/crm\/parties\/[^/]+$/.test(pathname))
    return {
      module: 'crm',
      action: 'view',
      anyOf: (
        ['pos', 'scheduling', 'stock', 'finance', 'sales', 'support', 'memberships'] as const
      ).map((module) => ({
        module,
        action: 'view' as const,
      })),
    };
  let best: readonly [string, Module] | null = null;
  for (const entry of API_WRITE_PREFIXES)
    if (
      (pathname === entry[0] || pathname.startsWith(`${entry[0]}/`)) &&
      (!best || entry[0].length > best[0].length)
    )
      best = entry;
  return best ? { module: best[1], action: 'view' } : null;
}

export function apiWriteCapability(
  pathname: string,
  method: string,
): {
  module: Module;
  action: PermAction;
  /** Holding any ONE of these also passes (CUSTOMER_REGISTRATION_ALTERNATIVES). */
  anyOf?: ReadonlyArray<{ module: Module; action: PermAction }>;
} | null {
  if (!WRITE_METHODS.has(method)) return null;
  if (
    method === 'PATCH' &&
    (pathname === '/api/organizations/branding' || pathname === '/api/tenants/me')
  )
    return { module: 'settings', action: 'manage' };
  if (pathname === '/api/nav/access' || pathname === '/api/roles/overrides')
    return { module: 'roles', action: 'edit' };
  if (isSelfOnlyObservation(pathname, method)) return null;
  if (pathname.startsWith('/api/scheduling/public/')) return null; // anonymous booking
  // POST /api/join-requests (exact path only) is the APPLICANT creating their
  // own request — any authenticated user, not an org-capability holder. The
  // admin-side approve/deny/[id] and the join-links prefix stay gated below.
  if (pathname === '/api/join-requests' && method === 'POST') return null;
  // POST /api/sandbox/query is a READ (a declarative SELECT), not a write. It
  // must not inherit the `/api/sandbox` → settings:manage write entry below,
  // or a member with only `crm:view` could never query the one configurable
  // read endpoint it is designed for (spec 010 US2). The route gates itself on
  // the requested DATASET's own module `view` capability — which this central
  // guard cannot express, since the module varies per request body.
  if (pathname === '/api/sandbox/query' && method === 'POST') return null;
  // Stock corrections (spec 124): the read-only preview and the apply POST (exact paths) authenticate
  // canonically; the service derives the stock/POS/cost capabilities from the VERIFIED effect, which a
  // client flag cannot declare (a stockless swap needs no stock:manage). Near-prefix paths stay gated.
  if (
    method === 'POST' &&
    (pathname === '/api/stock/corrections/preview' || pathname === '/api/stock/corrections')
  )
    return null;
  // Cancelling an unresolved create request does not cancel an existing plan.
  if (
    method === 'POST' &&
    /^\/api\/pos\/plans\/operations\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/cancel$/i.test(
      pathname,
    )
  ) {
    return { module: 'pos', action: 'create' };
  }
  // Voiding a sale and the till settings are a manager's work: `pos:manage` alone, as the handlers
  // and the buttons say. A role may hold it without `pos:edit`.
  if (
    (method === 'PUT' && pathname === '/api/pos/settings') ||
    (method === 'POST' &&
      /^\/api\/pos\/tickets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/void$/i.test(
        pathname,
      ))
  )
    return { module: 'pos', action: 'manage' };
  // Closing / reopening the agenda (spec 147) is booking work: whoever may create an
  // appointment — from the scheduling calendar OR the POS one — may close and reopen.
  if (
    method === 'POST' &&
    (pathname === '/api/scheduling/closures' ||
      /^\/api\/scheduling\/closures\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/reopen$/i.test(
        pathname,
      ))
  )
    return { module: 'scheduling', action: 'create', anyOf: [{ module: 'pos', action: 'create' }] };
  // My Work holds records of three areas; the route requires edit on the record's own area.
  if (method === 'PATCH' && pathname === '/api/work/reassign')
    return {
      module: 'crm',
      action: 'edit',
      anyOf: [
        { module: 'support', action: 'edit' },
        { module: 'sales', action: 'edit' },
      ],
    };
  if (method === 'POST') {
    const readEndpoint = READ_POST_ENDPOINTS.find(([pattern]) => pattern.test(pathname));
    if (readEndpoint) return { module: readEndpoint[1], action: 'view' };
  }
  let best: readonly [string, Module] | null = null;
  for (const entry of API_WRITE_PREFIXES) {
    const prefix = entry[0];
    if (
      (pathname === prefix || pathname.startsWith(`${prefix}/`)) &&
      (!best || prefix.length > best[0].length)
    ) {
      best = entry;
    }
  }
  if (!best) return null;
  const module = best[1];
  const action: PermAction =
    module === 'settings'
      ? 'manage'
      : method === 'DELETE'
        ? 'delete'
        : method === 'POST' && CREATE_COLLECTION_ENDPOINTS.has(pathname)
          ? 'create'
          : 'edit';
  const anyOf = method === 'POST' ? CUSTOMER_REGISTRATION_ALTERNATIVES[pathname] : undefined;
  return anyOf ? { module, action, anyOf } : { module, action };
}

/**
 * Gate a request on an RBAC capability in the caller's active org. Platform admins
 * (profiles.role='admin', incl. the dev AUTH_DISABLED bypass which has no
 * supabaseId) always pass; otherwise the user must hold the capability via their
 * org roles. Throws 401/403 SvelteKit errors (a page navigation goes Home instead of 403). Returns the resolved caps on success.
 */
export async function requireOrgCapability(
  locals: App.Locals,
  module: Module,
  action: PermAction,
): Promise<Capabilities | null> {
  const user = locals.user;
  if (!user) throw error(401, 'Authentication required');
  if (user.role === 'admin') return null; // platform-admin superuser
  if (!locals.tenantCtx) throw error(401, 'tenant context required');
  // Name the module/action actually checked — a generic "manage roles" message
  // was wrong for every module (e.g. a staff member blocked on `stock: manage`
  // saw a roles-page error that had nothing to do with stock).
  const denied = `${module}: ${action} required`;
  if (!user.supabaseId) refuseView(locals, denied);
  const caps = await resolveCapabilities(locals.tenantCtx.tenantId, user.supabaseId);
  if (!caps.can(module, action)) refuseView(locals, denied);
  return caps;
}

export interface FreshCapabilitySnapshot {
  capabilities: Capabilities;
  roles: string[];
  membershipRole: string | null;
  roleModel: OrganizationRoleModel;
  realCapabilities: Capabilities;
  realRoles: string[];
}

/**
 * Does this person hold one of these roles in Team now? During a role preview the real and the
 * previewed roles must both hold one. In the organization role model Team has no such roles (its keys
 * are all `custom-*`), so there the membership still says who the owner or an administrator is.
 */
export function holdsTeamRole(
  who: Pick<FreshCapabilitySnapshot, 'roleModel' | 'membershipRole' | 'roles' | 'realRoles'>,
  ...wanted: ('owner' | 'admin')[]
): boolean {
  if (who.roleModel === 'organization') return wanted.some((role) => role === who.membershipRole);
  return [who.realRoles, who.roles].every((held) => wanted.some((role) => held.includes(role)));
}

/** The same owner rule for a stored member row, for the guards that keep an organization's last owner. */
export function countsAsOwner(
  assignedRoleKeys: readonly string[],
  membershipRole: string | null,
  roleModel: OrganizationRoleModel,
): boolean {
  const roles = resolveMemberRoleKeys(assignedRoleKeys, membershipRole, roleModel);
  return holdsTeamRole({ roleModel, membershipRole, roles, realRoles: roles }, 'owner');
}

/** Neutral input of the shared pure composer; legacy rows and bridge rows both normalize to it. */
interface AuthorityCompositionInput {
  membershipRole: string | null;
  assignedRoleKeys: readonly string[];
  roleModel: string | null;
  defaultRoleKey: string | null;
  localRoleKeys: readonly string[];
  rules: readonly CapabilityOverrideRow[];
}

/** Pure policy composition (no SQL/pool/network): the single copy of the role/simulation semantics. */
function composeFreshCapabilities(
  input: AuthorityCompositionInput,
  effective: ReturnType<typeof currentEffectiveAuthority>,
  parsePolicy: (org: { role_model: string | null; default_role_key: string | null }) => {
    roleModel: OrganizationRoleModel;
  },
): FreshCapabilitySnapshot {
  const policy = parsePolicy({
    role_model: input.roleModel,
    default_role_key: input.defaultRoleKey,
  });
  const rules = [...input.rules];
  const roles = resolveMemberRoleKeys(
    input.assignedRoleKeys,
    input.membershipRole,
    policy.roleModel,
    policy.roleModel === 'organization' ? input.localRoleKeys : [],
  );
  const realCapabilities = buildCapabilities(roles, rules);
  const simulatedRoles =
    effective &&
    !effective.invalid &&
    (policy.roleModel === 'legacy' ||
      (policy.roleModel === 'organization' && input.localRoleKeys.includes(effective.roleKey)))
      ? [effective.roleKey]
      : [];
  return {
    // A live simulation cannot restore grants revoked from the real actor.
    capabilities: effective
      ? narrowAdmittedCapabilities(
          narrowAdmittedCapabilities(
            buildCapabilities(simulatedRoles, rules),
            effective.capabilities,
          ),
          realCapabilities,
        )
      : realCapabilities,
    roles: effective ? simulatedRoles : roles,
    membershipRole: input.membershipRole,
    roleModel: policy.roleModel,
    realCapabilities,
    realRoles: roles,
  };
}

/** Compose a snapshot from the operator authority bridge rows (reads the effective authority once). */
export async function composeFreshCapabilitiesFromAuthorityRows(
  rows: import('$server/auth/active-operator-principal').OperatorAuthorityRows,
  orgId: string,
  profileId: string,
): Promise<FreshCapabilitySnapshot> {
  const { parseOrganizationRolePolicy } = await import('./organization-role-policy');
  return composeFreshCapabilities(
    { ...rows },
    currentEffectiveAuthority(orgId, profileId),
    parseOrganizationRolePolicy,
  );
}

/** Operator snapshot path: bridge false mode (READ ONLY RR, no locks), then the shared composer. */
export async function resolveFreshCapabilitiesReadOnlyInTransaction(
  tx: import('$server/db/with-org-core').CoreTx,
  orgId: string,
  profileId: string,
): Promise<FreshCapabilitySnapshot> {
  const { readOperatorAuthorityReadOnlyInTx } =
    await import('$server/auth/active-operator-principal');
  return composeFreshCapabilitiesFromAuthorityRows(
    await readOperatorAuthorityReadOnlyInTx(tx, orgId, profileId),
    orgId,
    profileId,
  );
}

/** Operator write-admission path: bridge true mode (advisory + row locks), then the shared composer. */
export async function resolveFreshOperatorCapabilitiesForWriteInTransaction(
  tx: import('$server/db/with-org-core').CoreTx,
  orgId: string,
  profileId: string,
): Promise<FreshCapabilitySnapshot> {
  const { readOperatorAuthorityForWriteInTx } =
    await import('$server/auth/active-operator-principal');
  return composeFreshCapabilitiesFromAuthorityRows(
    await readOperatorAuthorityForWriteInTx(tx, orgId, profileId),
    orgId,
    profileId,
  );
}

/** Uncached row adapter for short admission transactions; same role semantics as navigation. Legacy callers only. */
export async function resolveFreshCapabilitiesInTransaction(
  tx: import('$server/db/with-org-core').CoreTx,
  orgId: string,
  profileId: string,
): Promise<FreshCapabilitySnapshot> {
  const { sql } = await import('drizzle-orm');
  const members = await tx.execute<{ role: string | null }>(
    sql`select role from organization_members where organization_id=${orgId}::uuid and profile_id=${profileId}::uuid for share`,
  );
  if (!members[0])
    return {
      capabilities: buildCapabilities([], []),
      roles: [],
      membershipRole: null,
      roleModel: 'legacy',
      realCapabilities: buildCapabilities([], []),
      realRoles: [],
    };
  const assigned = await tx.execute<{ role_key: string }>(
    sql`select role_key from member_roles where org_id=${orgId}::uuid and profile_id=${profileId}::uuid for share`,
  );
  const [organization] = await tx.execute<{
    role_model: string | null;
    default_role_key: string | null;
  }>(
    sql`select to_jsonb(o)->>'role_model' as role_model,to_jsonb(o)->>'default_role_key' as default_role_key from organizations o where id=${orgId}::uuid for share`,
  );
  const { parseOrganizationRolePolicy } = await import('./organization-role-policy');
  const policy = parseOrganizationRolePolicy(organization);
  const localRoles =
    policy.roleModel === 'organization'
      ? await tx.execute<{ key: string }>(
          sql`select key from org_roles where org_id=${orgId} for share`,
        )
      : [];
  const rules = await tx.execute<CapabilityOverrideRow & Record<string, unknown>>(
    sql`select role_key,module,can_view,can_create,can_edit,can_delete,can_export,can_manage,if_owner,field_level from permission_rules where org_id=${orgId}::uuid for share`,
  );
  return composeFreshCapabilities(
    {
      membershipRole: members[0].role,
      assignedRoleKeys: assigned.map((row) => row.role_key),
      roleModel: organization?.role_model ?? null,
      defaultRoleKey: organization?.default_role_key ?? null,
      localRoleKeys: localRoles.map((row) => row.key),
      rules,
    },
    currentEffectiveAuthority(orgId, profileId),
    parseOrganizationRolePolicy,
  );
}
