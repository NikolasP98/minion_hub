import { page } from '$app/state';
import { can } from './policy';
import { canAccessRoute, type RouteAccessContext } from '$lib/routes/route-access-policies';
import {
  featureForPath,
  resolveModuleForPath,
  isModuleAvailable,
  type ModuleStates,
} from '$lib/modules/availability';
import { isModuleVisibleForKind, type OrgKind } from '$lib/org-kind';
import { canonicalPath } from '$lib/canonical-path';
import { customPagesEnabled, isCustomPagePath } from '$lib/custom-pages/availability';
import { instanceAllowed, resolveNavInstance } from '$lib/nav/custom-sections';
import { navConfig } from '$lib/nav/nav-config.svelte';
import { adminOnlyPageHidden } from '$lib/services/gateway/platform-admin-methods';
import { hasFeature } from './premium';

interface ClientAccessData {
  roleSimulation?: { active: boolean; invalid: boolean };
  user?: { role?: 'user' | 'admin' } | null;
  permissions?: { permissions?: string[]; pageRules?: Record<string, boolean> } | null;
  activeOrgKind?: OrgKind | null;
  moduleStates?: ModuleStates;
  orgApps?: readonly string[];
  costsResultEnabled?: boolean;
  appointmentJourney?: boolean;
}

function accessData(): ClientAccessData {
  return page.data as ClientAccessData;
}

function routeAccessContext(): RouteAccessContext {
  const data = accessData();
  const role = data.user?.role;
  return {
    authenticated: Boolean(data.user),
    role,
    permissions: new Set(data.permissions?.permissions ?? []),
  };
}

/** Client-side capability check sourced from `page.data`. */
export function canClient(key: string): boolean {
  const data = accessData();
  const user = data.user?.role ? { role: data.user.role } : null;
  const perms = data.permissions?.permissions ?? [];
  return can(key, user, new Set(perms));
}

/**
 * Can the current user perform a write action on a business module? Consults the
 * `<module>:<action>` legacy strings `capsToLegacyPermissions` emits (mirrors the
 * (module, action) pair `apiWriteCapability` enforces server-side for that write
 * API) — so a gated button and its API call read the same matrix.
 */
export function canAct(module: string, action: string): boolean {
  const perms = accessData().permissions?.permissions ?? [];
  return perms.includes(`${module}:${action}`);
}

export { hasFeature };

function planGrantsPath(canonical: string): boolean {
  const feature = featureForPath(canonical);
  return !feature || hasFeature(feature);
}

/**
 * Spec 045: is the page this URL renders admin-only for this viewer? A custom nav
 * entry (`/<section>/<slug>~<id>`, spec 037) renders its TARGET route, so the target
 * is what gets judged.
 */
export function adminOnlyUrlHidden(pathname: string): boolean {
  const path = canonicalPath(pathname.split(/[?#]/, 1)[0] || '/');
  const hit = resolveNavInstance(navConfig(), path);
  return adminOnlyPageHidden(hit ? hit.target + hit.rest : path);
}

/**
 * Evaluate a live href through the same route policy registry the server layout,
 * design manifest, global navigation, and command palette consult.
 *
 * Also applies org-kind visibility (S3/WP1 R2/R6): the command palette, nav
 * hotkey chords (GNav.svelte), and SettingsNav all route through this one
 * function, so kind-hidden modules (Team/Stock/POS/Workforce/… for personal
 * orgs) stop being offered client-side without duplicating the check at each
 * call site. The same snapshot includes module switches and org apps. This is
 * a UI-offer check, not the enforcement boundary.
 */
export function canViewPath(path: string): boolean {
  if (accessData().roleSimulation?.invalid)
    return canonicalPath(path.split(/[?#]/, 1)[0]) === '/account/home';
  // Spec 045: pages that only a gateway admin's pass can serve are not offered to anyone else.
  if (adminOnlyUrlHidden(path)) return false;
  const { activeOrgKind: kind, moduleStates = {}, orgApps: apps } = accessData();
  const availability = { kind, moduleStates, apps };
  // Spec 037: an instance path is judged by its TARGET's kind visibility plus the
  // page grant AND the module floor (same `instanceAllowed` resolve + guards use),
  // so the sidebar never offers a link that would 403.
  const canonical = canonicalPath(path.split(/[?#]/, 1)[0] || '/');
  if (isCustomPagePath(canonical) && !customPagesEnabled()) return false;
  if (!planGrantsPath(canonical)) return false;
  // Spec 214: offered only where the release switch is on (nav, command palette, assistant).
  if (canonical === '/finances/result' && !accessData().costsResultEnabled) return false;
  if (canonical === '/pos/journey' && !accessData().appointmentJourney) return false;
  const hit = resolveNavInstance(navConfig(), canonical);
  if (hit) {
    if (isCustomPagePath(hit.target + hit.rest) && !customPagesEnabled()) return false;
    if (!planGrantsPath(hit.target)) return false;
    const m = resolveModuleForPath(hit.target);
    if (
      m &&
      (!isModuleVisibleForKind(m.moduleId, kind) || !isModuleAvailable(m.moduleId, availability))
    )
      return false;
    return instanceAllowed(hit.page, new Set(accessData().permissions?.permissions ?? []));
  }
  const match = resolveModuleForPath(path.split(/[?#]/, 1)[0] || '/');
  if (
    match &&
    (!isModuleVisibleForKind(match.moduleId, kind) ||
      !isModuleAvailable(match.moduleId, availability))
  )
    return false;
  const nativeRule = accessData().permissions?.pageRules?.[canonical];
  if (nativeRule !== undefined) return nativeRule;
  return canAccessRoute(path, routeAccessContext());
}
