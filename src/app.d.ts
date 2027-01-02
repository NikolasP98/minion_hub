import type { TenantContext } from '$server/services/base';
import type { OrgKind } from '$lib/org-kind';
import type { ModuleStates } from '$lib/modules/availability';
import type { NavConfig } from '$lib/nav/custom-sections';
import type { PeekState } from '$lib/records/peek.svelte';

declare global {
  interface ImportMetaEnv {
    readonly VITE_DESKTOP?: string;
  }

  namespace App {
    /** Shallow-routing state (`pushState`). `peek` = a record open in a modal/tray. */
    interface PageState {
      peek?: PeekState;
    }
    interface Error {
      /** Machine-readable error code, set by stock API's handleStockError
       *  (and any other route that wants a client-distinguishable 409/4xx
       *  without string-matching `message`). */
      code?: string;
      /** Facts behind `code` for the client's own message (stock negative_stock: item, onHand, requested). */
      details?: Record<string, string | number>;
      /** Entitlement feature key on a `premium_required` 403 (spec 043). */
      feature?: string;
    }
    interface Locals {
      /**
       * 'dev' iff this process's Supabase connection targets loopback (see
       * $server/dev-backend.ts's isDevBackend). Set once per process by
       * hooks.server.ts's backendModeHandle, first in the handle sequence —
       * always present on a real request, never recomputed per request.
       * Gates /api/dev/* and drives the Topbar DEV/PRD badge via
       * page.data.env. Optional (not required) only so hand-built `Locals`
       * fixtures elsewhere in the test suite don't all need updating —
       * requireDevBackend() treats a missing value as 'prd' (fail closed).
       */
      backend?: 'dev' | 'prd';
      /** Verified GoTrue claim, never a client role/cookie. */
      authSessionId?: string;
      requestCapabilities?: import('$server/auth/effective-authority').RequestCapabilityScope;
      actualUser?: Locals['user'];
      roleSimulation?: import('$lib/role-simulation').RoleSimulationState;
      /** Role picker catalog read during this request's own admission; set only when the (app) layout loads. */
      shellRoleSimulation?: import('$lib/role-simulation').RoleSimulationState;
      /** The user's organizations as read by this request's identity step (GET/HEAD only). */
      memberships?: import('$server/services/canonical-directory.service').CanonicalOrganizationMembership[];
      user?: {
        id: string;
        supabaseId?: string;
        email: string;
        displayName: string | null;
        avatarUrl?: string | null;
        role: 'user' | 'admin';
        createdAt?: string | null;
        username?: string | null;
        /** profiles.onboarded_at — null means the first-run user setup
         *  flow at /onboarding has not run yet. */
        onboardedAt?: string | null;
      };
      // Legacy session slot — Better Auth set this; Supabase mode leaves it
      // unset. Kept (minimally typed) for the defensive org-activation read in
      // (app)/+layout.server.ts, which treats "no activeOrganizationId" as the
      // always-true Supabase case.
      session?: { activeOrganizationId?: string | null };
      orgId?: string;
      /** Build channel this request selected (spec §D4). Set by
       * buildChannelHandle from the client's cookie; 'prd' unless explicitly
       * 'dev'. Read it directly, or `currentBuildChannel()` where locals
       * aren't in reach. */
      buildChannel?: 'dev' | 'prd';
      tenantCtx?: TenantContext;
      /** Full org nav config, set by hooks.server.ts finishApp for app page requests; consumed by the alias guards (spec 037). */
      navConfig?: NavConfig;
      /** Set by effectiveGuardPath: true = an instance's page rule already decided navigation, false = an explicit built-in page row denies, undefined = run the registry decision (spec 037 Amendment B). */
      pageRule?: boolean;
      /** Page navigations only: where a refused view goes instead of a 403 (hooks.server.ts, $server/auth/refuse-view). */
      deniedHome?: string;
      // serverId is set for metrics Bearer-token auth
      serverId?: string;
      /**
       * Org kind resolved once during identity resolution (the same
       * organization_members query that already resolves orgId — no extra
       * getTenant round trip, routing-simplification spec S2/R2).
       * Undefined/null = unresolved. The `(app)` route hook guard
       * ($lib/modules/route-guard.ts) FAILS CLOSED on this for
       * kind-restricted modules — do NOT treat it as "business" the way
       * org-kind.ts's UI-only default does.
       */
      orgKind?: OrgKind | null;
      /**
       * Per-org module-toggle snapshot (modules.service.ts's
       * listModuleStates, cached 5-min TTL + SWR), loaded once per request in
       * hooks.server.ts's finishApp for authenticated `(app)` page requests.
       * Consumed by the route hook guard and by data-bearing route loads
       * that used to call isModuleEnabled directly (routing-simplification
       * spec S2/R3/R5).
       */
      moduleStates?: ModuleStates;
      /** Page/navigation app snapshot (spec 156). Absent means not checked. */
      orgApps?: readonly string[];
      /**
       * Org plan features for the UI (spec 043), resolved once by the module guard in
       * hooks.server.ts for authenticated `(app)` page requests. Full catalog when
       * ENTITLEMENTS_ENFORCED is off or the lookup failed.
       */
      entitlements?: { plan: string; features: string[] };
      // workforceIdentity is minted per-request by workforceIdentityHandle in hooks.server.ts
      workforceIdentity?: {
        token: string;
        userId: string;
        companyId: string | null;
        roleKeys: string[];
        roleAuthority: 'signed' | 'board';
      };
    }
  }
}

export {};
