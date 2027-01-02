import { currentBuildChannel, currentDevGatewayPick } from '$server/gateway-channel';
import type { LayoutServerLoad } from './$types';
import { redirect, isHttpError } from '@sveltejs/kit';
import { requireAuth } from '$server/auth/authorize';
import { loadPermissionsForUser } from '$server/services/permissions.service';
import { loadWorkspacesForUser } from '$server/services/workspaces.service';
import { loadOrganizationsForUser } from '$server/services/organizations.service';
import { requiresOnboarding } from '$lib/onboarding/gate';
import { loadPersonalAgentForUser } from '$server/services/personal-agent.service';
import { ensureActivePersonalAgent } from '$server/services/personal-agent-provisioner';
import { getTenant } from '$server/services/tenant.service';
import { loadHostsForUser, type HostsLoadResult } from '$server/services/hosts.service';
import { loadUserPreferences } from '$server/services/preferences.service';
import { getDb } from '$server/db/client';
import { resolveSupabaseTenant } from '$server/auth/supabase-bridge.runtime';
import { datasetCtx, isDenied, shellCtx } from '$server/auth/dataset-ctx';
import { listBrainAgentIds } from '$server/services/brain-agents.service';
import { readTableConfig } from '$server/services/table-config.service';
import type { TableConfig } from '$lib/tables/registry';
import { readNavConfig } from '$server/services/nav-config.service';
import { EMPTY_NAV_CONFIG, visibleNavConfig } from '$lib/nav/custom-sections';
import { dev } from '$app/environment';
import { withCoreDbRecovery, withCriticalCoreDb } from '$server/db/pg-client';
import { shareInflight } from '$server/utils/inflight-singleflight';
import { captureServerEvent } from '$lib/server/posthog';
import { requestIdentity, distinctIdFor } from '$lib/server/observability-context';
import { inactiveSimulation } from '$lib/role-simulation';
import { loadRoleSimulationState } from '$server/services/role-simulation.service';
import { resolveBranding } from '$lib/branding';
import { ALL_FEATURE_KEYS } from '$server/entitlements/evaluate';
import { appointmentJourneyEnabled } from '$server/services/appointment-journey-config';
import { costsResultEnabled } from '$server/services/costs-result-config';
import { whatsAppPageActive } from '$server/services/whatsapp-page.service';

const SLOW_LOAD_WARNING_MS = 3_000;

async function traceLayoutLoad<T>(name: string, promise: Promise<T>): Promise<T> {
  if (!dev) return promise;
  const startedAt = Date.now();
  let warned = false;
  const timer = setTimeout(() => {
    warned = true;
    console.warn(`[app-layout] ${name} still pending after ${SLOW_LOAD_WARNING_MS}ms`);
  }, SLOW_LOAD_WARNING_MS);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    if (warned) console.info(`[app-layout] ${name} settled after ${Date.now() - startedAt}ms`);
  }
}

/**
 * Authenticated (app)/* layout server load.
 *
 * Returns a single bundle that powers the client-side feature stores
 * (`userState`, `permissionsState`, `hostsState`, `workspacesState`,
 * `personalAgentState`, `preferencesState`) without any post-mount
 * fetches. This eliminates the OAuth-transition 401 race where the
 * SPA fired 6+ parallel `/api/*` fetches before the session cookie
 * context was fully resolved.
 *
 * Each domain gets its own `depends()` key so client code can call
 * `invalidate('app:permissions')`, `invalidate('app:hosts')`, etc.
 * for targeted re-fetches without reloading the whole bundle.
 *
 * The request hook resolves fresh canonical membership and recovers stale org
 * selections only during safe app-page navigation. This defensive fallback
 * handles loads without a tenant context; users with no memberships go to /join.
 */
export const load: LayoutServerLoad = async ({
  locals,
  depends,
  cookies,
  untrack,
  route,
  request,
}) => {
  // Navigation independence (perf spec 2026-08-22 §S3): this load reads no
  // `url` at all, so it does NOT re-run on every navigation. The route-policy
  // guard that needed a tracked pathname moved to hooks.server.ts
  // (applyRouteAccessGuard); this bundle re-runs only on its explicit
  // `depends` invalidations.
  // Prod-visible regression guardrail: log the total layout-load duration when
  // it crosses the slow threshold (the per-sub-load `traceLayoutLoad` above is
  // dev-only). Only slow loads log, so this stays quiet on healthy requests.
  const loadStartedAt = Date.now();
  depends(
    'app:branding',
    'app:user',
    'app:permissions',
    'app:workspaces',
    'app:organizations',
    'app:personalAgent',
    'app:hosts',
    'app:preferences',
    'app:table-config',
    'app:nav-config',
    'app:plugins',
  );

  const user = requireAuth(locals);
  const roleSimulation = locals.roleSimulation?.active
    ? locals.roleSimulation
    : (locals.shellRoleSimulation ??
      (await loadRoleSimulationState(locals).catch((cause: unknown) => {
        if (!isHttpError(cause) || cause.status !== 503) throw cause;
        return { ...(locals.roleSimulation ?? inactiveSimulation()), eligible: false, roles: [] };
      })));
  const appAvailability: Pick<App.Locals, 'orgApps'> = { orgApps: locals.orgApps };
  const emptyHosts: HostsLoadResult = {
    servers: [],
    authoritative: true,
    orgAssignedHostId: null,
    channels: [],
    defaultChannel: null,
  };
  if (roleSimulation.active && !locals.tenantCtx) {
    // Membership can disappear mid-session. Keep only the account escape shell;
    // no tenant handle is fabricated and no revoked organization data is loaded.
    return {
      user,
      branding: resolveBranding(null),
      roleSimulation,
      permissions: { permissions: [] as string[], roles: [roleSimulation.roleKey ?? ''] },
      schedulingEnabled: false,
      stockEnabled: false,
      moduleStates: {},
      ...appAvailability,
      workspaces: [],
      organizations: [],
      activeOrgId: null,
      activeOrgKind: 'business' as const,
      personalAgent: { agent: null },
      hosts: emptyHosts,
      preferences: { preferences: {} as Record<string, unknown> },
      brainAgentIds: [],
      tableConfig: {} as TableConfig,
      navConfig: EMPTY_NAV_CONFIG,
      entitlements: { plan: 'base', features: [] as string[] },
      whatsappActive: false,
    };
  }

  // Defensive org-activation: hooks.server.ts seeds locals.tenantCtx + orgId
  // whenever the user has a resolvable org. Only when it COULDN'T (no tenantCtx)
  // do we look one up here, or fail clearly if the user has no memberships.
  // (The old `!locals.session?.activeOrganizationId` guard was Better-Auth cruft:
  // Supabase mode never sets a session row, so it was always true and forced a
  // redundant resolveSupabaseTenant round-trip on every app page load.)
  if (!locals.tenantCtx) {
    // Tenancy source of truth = Supabase organization_members (keyed by profile
    // uuid). The active_org cookie carries an explicit org selection.
    const preferredOrgId = cookies.get('active_org') ?? null;
    const orgId = user.supabaseId
      ? (await resolveSupabaseTenant(user.supabaseId, preferredOrgId))?.orgId
      : undefined;

    if (!orgId) {
      throw redirect(303, '/join');
    }
    // Seed locals for THIS request so the bundle queries below see the org. The
    // Turso db handle stays on the ctx for telemetry/servers reads; tenantId is
    // the canonical Supabase org id. (Better-Auth session.activeOrganizationId
    // persistence was removed — Supabase mode has no Turso session row.)
    locals.orgId = orgId;
    locals.tenantCtx = { db: getDb(), tenantId: orgId };
  }

  const coreLoadKey = [
    'app-layout-core',
    user.id,
    user.supabaseId ?? '',
    user.role ?? '',
    locals.orgId ?? locals.tenantCtx?.tenantId ?? '',
    roleSimulation.generation,
    roleSimulation.roleKey ?? '',
    roleSimulation.invalid ? 'invalid' : '',
    ...(currentBuildChannel() === 'dev'
      ? [
          'dev',
          JSON.stringify(currentDevGatewayPick(locals.orgId ?? locals.tenantCtx?.tenantId ?? null)),
        ]
      : []),
  ].join(':');

  // Spec 168 (item 118 review): the Home dock links to the WhatsApp page only when the
  // persisted switch for this organisation's build-channel gateway is known to be on.
  // Started here so it runs alongside the bundle below; a failed read (null) hides it.
  const whatsappActive = shellCtx(locals)
    .then((ctx) => (ctx ? whatsAppPageActive(ctx) : false))
    .catch(() => null);
  const [permissions, organizations, coreBundle] = await Promise.all([
    traceLayoutLoad('permissions', loadPermissionsForUser(locals, user.id)),
    traceLayoutLoad('organizations', loadOrganizationsForUser(locals, user.id, locals.memberships)),
    withCriticalCoreDb(() =>
      withCoreDbRecovery(() =>
        shareInflight(
          coreLoadKey,
          () =>
            Promise.all([
              traceLayoutLoad(
                'workspaces',
                roleSimulation.active
                  ? Promise.resolve([])
                  : loadWorkspacesForUser(locals, user.supabaseId),
              ),
              traceLayoutLoad(
                'personal-agent',
                roleSimulation.active
                  ? Promise.resolve({ agent: null })
                  : loadPersonalAgentForUser(locals, user.id, user.supabaseId),
              ),
              traceLayoutLoad(
                'hosts',
                roleSimulation.active
                  ? Promise.resolve(emptyHosts)
                  : loadHostsForUser(locals, user.id, user.role),
              ),
              traceLayoutLoad('preferences', loadUserPreferences(locals, user.supabaseId)),
              // Provisioned brain agents (brain-<uuid>) don't have org-shaped names, so
              // the client-side agent-org partition (agent-org.ts) can't place them by
              // name alone — feed it the active org's real assignment instead. Fail-soft:
              // never let a brains-table hiccup break the whole app shell's load.
              traceLayoutLoad(
                'brain-agent-ids',
                // Brain assignment is BRAINS data: own handle; denied => none (spec 039).
                datasetCtx(locals, 'brains')
                  .then((ctx) => (isDenied(ctx) ? [] : listBrainAgentIds(ctx)))
                  .catch(() => [] as string[]),
              ),
              // Org table config (ID prefixes, field overrides) for every
              // DataTable on the page. Fail-soft: defaults render on a hiccup.
              traceLayoutLoad(
                'table-config',
                shellCtx(locals)
                  .then((ctx) => (ctx ? readTableConfig(ctx) : ({} as TableConfig)))
                  .catch(() => ({}) as TableConfig),
              ),
              // Org custom nav sections (spec 037), filtered per member below.
              // Fail-soft: no custom sections on a hiccup.
              traceLayoutLoad(
                'nav-config',
                shellCtx(locals)
                  .then((ctx) => (ctx ? readNavConfig(ctx) : EMPTY_NAV_CONFIG))
                  .catch(() => EMPTY_NAV_CONFIG),
              ),
            ]),
          2_000,
        ),
      ),
    ),
  ]);
  const [workspaces, personalAgent, hosts, preferences, brainAgentIds, tableConfig, navConfigFull] =
    coreBundle;

  const activeOrgId = organizations.activeOrgId;
  // One combined request-scoped identity/kind read. Shell identity never needs Settings access.
  let branding = resolveBranding(null);
  let activeOrgKind = locals.orgKind;
  if (activeOrgId) {
    try {
      const own = locals.memberships?.find((org) => org.id === activeOrgId);
      const tenant =
        own?.hub_name !== undefined
          ? own
          : await traceLayoutLoad(
              'active-tenant-identity',
              getTenant({ db: getDb(), tenantId: activeOrgId }),
            );
      branding =
        tenant?.id === activeOrgId
          ? resolveBranding(tenant)
          : { ...resolveBranding(null, 'unavailable'), orgId: activeOrgId };
      activeOrgKind = tenant?.id === activeOrgId ? (tenant.kind ?? locals.orgKind) : locals.orgKind;
    } catch (cause) {
      if (isHttpError(cause) && [401, 403].includes(cause.status)) throw cause;
      branding = { ...resolveBranding(null, 'unavailable'), orgId: activeOrgId };
    }
  }

  // Central route-policy guard moved to hooks.server.ts
  // (applyRouteAccessGuard, perf spec 2026-08-22 §S3) — it must run per
  // navigation, and keeping it here forced this whole bundle to re-run per nav.

  // Personal-agent guarantee: provisioning is a MANDATORY part of user
  // creation, so an authenticated user must never dead-end on a "not
  // provisioned yet" screen. When the agent is missing or not yet active,
  // self-heal inline (server-side gateway provisioning — same privileged path
  // as /api/personal-agent/create). Rare path: runs only while non-active, and
  // it never blocks the user: a failed heal just leaves the floating assistant
  // showing "No personal agent provisioned" until the next attempt. (It used to
  // redirect to the /onboarding wizard — that wizard is gone.)
  let personalAgentBundle = personalAgent;
  if (
    !roleSimulation.active &&
    (!personalAgent.agent ||
      personalAgent.agent.provisioningStatus !== 'active' ||
      !personalAgent.agent.serverId)
  ) {
    const coreCtx = await shellCtx(locals);
    const healed = coreCtx
      ? await traceLayoutLoad(
          'personal-agent-self-heal',
          ensureActivePersonalAgent(coreCtx, { userId: user.id, email: user.email ?? '' }).catch(
            (err) => {
              console.error('[app-layout] personal-agent self-heal failed', err);
              return false;
            },
          ),
        )
      : false;
    if (healed)
      personalAgentBundle = await loadPersonalAgentForUser(locals, user.id, user.supabaseId);
  }

  // First-run setup gate (/onboarding). Two independent, non-exclusive flows,
  // each marked done by its own nullable timestamp; the org flow runs first.
  // `requiresOnboarding` is pure so the decision is unit-tested without a DB.
  if (
    !roleSimulation.active &&
    requiresOnboarding({
      userOnboardedAt: user.onboardedAt ?? null,
      activeOrg: organizations.organizations.find((org) => org.id === activeOrgId) ?? null,
    })
  ) {
    throw redirect(303, '/onboarding');
  }

  const loadMs = Date.now() - loadStartedAt;
  if (loadMs > SLOW_LOAD_WARNING_MS) {
    try {
      const identity = requestIdentity({
        routeId: untrack(() => route.id),
        method: request.method,
        headers: request.headers,
        locals,
      });
      console.warn(`[app-layout] load ${identity.route} took ${loadMs}ms`);
      captureServerEvent({
        distinctId: distinctIdFor(identity),
        event: 'app_layout_slow_load',
        properties: { ...identity, duration_ms: loadMs },
      });
    } catch {
      // Telemetry metadata must not change the application outcome.
    }
  }

  return {
    user,
    branding,
    roleSimulation,
    permissions,
    // Module states shape the SIDEBAR, which renders on every authenticated
    // page — not just inside the module's own subtree. They used to come from
    // `/pos/+layout.server.ts` alone, so anywhere outside /pos the POS section
    // nav silently dropped its scheduling-gated entry (owner 2026-10-14: "the
    // sidemenu looks weird, its missing items"). The hook already resolved the
    // per-request snapshot, so this is free here; `?? true` is the SAME default
    // the subtree layouts use, which is what the nav was missing.
    schedulingEnabled: locals.moduleStates?.scheduling ?? true,
    stockEnabled: locals.moduleStates?.stock ?? true,
    costsResultEnabled: costsResultEnabled(locals.tenantCtx.tenantId),
    appointmentJourney: appointmentJourneyEnabled(locals.tenantCtx.tenantId),
    moduleStates: locals.moduleStates ?? {},
    ...appAvailability,
    workspaces,
    organizations: organizations.organizations,
    activeOrgId: organizations.activeOrgId,
    activeOrgKind: activeOrgKind ?? 'business',
    personalAgent: personalAgentBundle,
    hosts,
    preferences,
    brainAgentIds,
    tableConfig,
    navConfig: visibleNavConfig(
      navConfigFull,
      new Set(permissions.permissions),
      permissions.permissions.includes('settings:manage'),
    ),
    // Spec 043: resolved by the module guard; the full catalog when it did not run for this request.
    entitlements: locals.entitlements ?? { plan: 'base', features: [...ALL_FEATURE_KEYS] },
    whatsappActive: await whatsappActive,
  };
};
