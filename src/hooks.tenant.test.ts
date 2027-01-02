import { beforeEach, describe, expect, it, vi } from 'vitest';
import { error, type Handle, type RequestEvent } from '@sveltejs/kit';

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  globalOrg: vi.fn(),
  db: vi.fn(),
  upsert: vi.fn(),
  writeCap: vi.fn(),
  hasCap: vi.fn(),
  requireCap: vi.fn(),
  reassign: vi.fn(),
  cronEnv: { CRON_SECRET: 'synthetic-marketplace-cron' } as Record<string, string>,
  marketplaceSync: vi.fn(),
  navConfig: vi.fn(),
  perms: vi.fn(),
  explicit: vi.fn(),
  moduleStates: vi.fn(),
  orgAppsRows: vi.fn(),
  enforced: { list: [] as string[] },
  planRows: vi.fn(),
  prefs: vi.fn(),
  admit: vi.fn(),
  clearSession: vi.fn(),
}));
vi.mock('$server/env-hoist', () => ({}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.cronEnv }));
vi.mock('$server/services/marketplace.service', () => ({
  syncMarketplaceAgents: mocks.marketplaceSync,
}));
vi.mock('@sentry/sveltekit', () => ({
  init: vi.fn(),
  sentryHandle:
    () =>
    ({ event, resolve }: Parameters<Handle>[0]) =>
      resolve(event),
  handleErrorWithSentry: (handler: unknown) => handler,
}));
vi.mock('$lib/i18n', () => ({
  i18n: {
    handle:
      () =>
      ({ event, resolve }: Parameters<Handle>[0]) =>
        resolve(event),
  },
}));
vi.mock('$lib/server/posthog', () => ({ getPostHogClient: async () => null }));
vi.mock('$lib/server/cache', () => ({
  initCache: async () => {},
  initCacheDataPlane: async () => {},
}));
vi.mock('$server/auth/resolve-identity', () => ({
  resolveIdentity: mocks.identity,
  clearRejectedSupabaseSession: mocks.clearSession,
}));
vi.mock('$server/services/role-simulation.service', async (original) => {
  const service = await original<typeof import('$server/services/role-simulation.service')>();
  mocks.admit.mockImplementation(service.admitRoleSimulation);
  return { ...service, admitRoleSimulation: mocks.admit };
});
vi.mock('$server/db/client', () => ({ getDb: mocks.db }));
vi.mock('@minion-stack/cache', async (orig) => ({
  ...(await orig<typeof import('@minion-stack/cache')>()),
  cached: (_key: unknown, _opts: unknown, load: () => unknown) => load(),
}));
vi.mock('$server/services/org-data-version', () => ({
  versionedRead: (_org: unknown, _domains: unknown, _key: unknown, load: () => unknown) => load(),
}));
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({ execute: mocks.planRows }),
  getOrgTransactionDb: () => ({
    transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({
        execute: async () => [],
        select: () => ({ from: () => ({ where: mocks.orgAppsRows }) }),
      }),
  }),
}));
vi.mock('$server/services/org-apps.service', async (original) => {
  const service = await original<typeof import('$server/services/org-apps.service')>();
  return { ...service, listOrgApps: vi.fn(service.listOrgApps) };
});
vi.mock('$server/supabase', () => ({ supabaseAdmin: () => ({ from: mocks.globalOrg }) }));
vi.mock('$server/services/server.service', () => ({ upsertServer: mocks.upsert }));
vi.mock('$server/services/hosts.service', () => ({ loadHostsForUser: vi.fn() }));
vi.mock('$server/services/ssrf-guard', () => ({
  assertSafeUrl: async () => {},
  SsrfBlockedError: class extends Error {},
}));
vi.mock('$server/services/rbac.service', async (original) => ({
  apiReadCapability: (await original<typeof import('$server/services/rbac.service')>())
    .apiReadCapability,
  apiWriteCapability: mocks.writeCap,
  hasOrgCapability: mocks.hasCap,
  requireOrgCapability: mocks.requireCap,
  resolveCapabilities: async () => ({ explicitView: mocks.explicit }),
}));
vi.mock('$server/services/assignment.service', async (original) => ({
  ...(await original<typeof import('$server/services/assignment.service')>()),
  reassign: mocks.reassign,
}));
vi.mock('$server/services/nav-config.service', () => ({ readNavConfig: mocks.navConfig }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ({ tenantId: 'member-org' }) }));
vi.mock('$server/services/permissions.service', () => ({
  loadPermissionsForUser: async () => ({ permissions: mocks.perms(), roles: [] }),
}));
vi.mock('$lib/permissions', async (orig) => ({
  ...(await orig<typeof import('$lib/permissions')>()),
  get DATASET_ENFORCED() {
    return mocks.enforced.list;
  },
}));
vi.mock('$server/services/modules.service', () => ({
  listModuleStates: async () => mocks.moduleStates(),
}));
vi.mock('$lib/server/workforce-identity', () => ({ mintWorkforceIdentity: vi.fn() }));
vi.mock('$lib/server/workforce-viewer', () => ({ trustedWorkforceViewerRoleKeys: vi.fn() }));
vi.mock('$server/services/user-preferences.service', () => ({
  getUserPreferences: async () => mocks.prefs(),
}));
vi.mock('$server/services/gateway.pg.service', () => ({
  isGatewayChannel: (channel: string) => ['prd', 'dev'].includes(channel),
  listOrgChannels: async () => ['prd'],
}));

import { handle } from './hooks.server';
import { deadSessionError } from '$server/services/role-simulation.service';
import { currentAiUsageScope } from '$server/ai-usage';
import { listOrgApps } from '$server/services/org-apps.service';

// SvelteKit's real sequence requires the request store normally opened by its server.
const kitRuntimePath = '@sveltejs/kit/internal/server';
const kitRuntime = (await import(kitRuntimePath)) as {
  with_request_store: <T>(store: unknown, fn: () => T) => T;
};
function runHook(input: Parameters<Handle>[0]) {
  return kitRuntime.with_request_store(
    {
      event: input.event,
      state: {
        tracing: { record_span: ({ fn }: { fn: (span: undefined) => unknown }) => fn(undefined) },
      },
    },
    () => handle(input),
  );
}
import { POST } from './routes/api/servers/+server';
import { PATCH as reassignWork } from './routes/api/work/reassign/+server';
import { GET as marketplaceTick } from './routes/api/marketplace/sync/tick/+server';
import { POST as marketplaceManualSync } from './routes/api/marketplace/sync/+server';

const user = {
  id: 'synthetic-user',
  supabaseId: 'synthetic-profile',
  email: 'synthetic@example.test',
  displayName: null,
  role: 'user' as const,
};
const ctx = { db: {} as never, tenantId: 'member-org' };
function event(path: string, method = 'POST'): RequestEvent {
  const url = new URL(path, 'https://hub.test');
  return {
    url,
    request: new Request(url, {
      method,
      // A string body defaults to text/plain, a form type the cross-site check (spec 143 P1) refuses without an Origin.
      headers: { 'content-type': 'application/json' },
      ...(method === 'POST'
        ? {
            body: JSON.stringify({
              name: 'Gateway',
              url: 'wss://gateway.test',
              token: 'synthetic',
            }),
          }
        : {}),
    }),
    locals: {},
    route: { id: path },
    cookies: { get: () => undefined },
    setHeaders: vi.fn(),
  } as unknown as RequestEvent;
}
async function post(path = '/api/servers') {
  return runHook({ event: event(path), resolve: async (ev) => POST(ev) });
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.identity.mockResolvedValue({ locals: { user }, bypassGate: false });
  mocks.db.mockReturnValue({});
  mocks.globalOrg.mockReturnValue({
    select: () => ({
      limit: () => ({ maybeSingle: async () => ({ data: { id: 'unrelated-global-org' } }) }),
    }),
  });
  mocks.upsert.mockResolvedValue('synthetic-server');
  mocks.writeCap.mockReturnValue(null);
  mocks.hasCap.mockResolvedValue(false);
  mocks.requireCap.mockResolvedValue(null);
  mocks.moduleStates.mockReturnValue({});
  mocks.orgAppsRows.mockResolvedValue([{ app: 'clinic' }, { app: 'extras' }]);
  mocks.perms.mockReturnValue([]);
  mocks.explicit.mockReturnValue(undefined);
  mocks.enforced.list = [];
  delete mocks.cronEnv.ENTITLEMENTS_ENFORCED;
  mocks.planRows.mockResolvedValue([{ kind: 'business', plan_key: null }]);
  mocks.prefs.mockResolvedValue({});
  mocks.navConfig.mockResolvedValue({
    version: 1,
    sections: [
      {
        id: 'sec001',
        slug: 'staff',
        label: 'Staff',
        pages: [{ id: 'k3x9q2', slug: 'sell', label: 'Sell', kind: 'link', target: '/pos/sell' }],
      },
    ],
    builtinSections: {
      appointments: [
        { id: 'a1b2c3', slug: 'new', label: 'New', kind: 'main', target: '/appointments' },
      ],
    },
    builtin: {},
  });
});

describe('a token whose auth session is gone (signed out elsewhere)', () => {
  function signedIn(path: string, method = 'GET') {
    const ev = event(path, method);
    (ev as { cookies: unknown }).cookies = {
      get: () => undefined,
      getAll: () => [],
      delete: vi.fn(),
    };
    return ev;
  }
  beforeEach(() => {
    mocks.identity.mockImplementation(async (ev: RequestEvent) => {
      ev.locals.authSessionId = '11111111-1111-4111-8111-111111111111';
      return { locals: { user, tenantCtx: ctx, orgId: 'member-org' }, bypassGate: false };
    });
  });
  const sessionProof = (status: number, message: string) => {
    try {
      error(status, message);
    } catch (cause) {
      mocks.admit.mockRejectedValueOnce(cause);
    }
  };
  const deadSession = () => mocks.admit.mockRejectedValueOnce(deadSessionError());
  it('sends a browser to /login with its return path and clears the auth cookies', async () => {
    deadSession();
    const ev = signedIn('/es/pos/sell?x=1');
    const resolve = vi.fn();
    const response = await runHook({ event: ev, resolve });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/login?redirectTo=%2Fpos%2Fsell%3Fx%3D1');
    expect(mocks.clearSession).toHaveBeenCalledWith(ev.cookies);
    expect(ev.locals).not.toHaveProperty('user');
    expect(ev.locals).not.toHaveProperty('authSessionId');
    expect(resolve).not.toHaveBeenCalled();
  });
  it('lets the login page render instead of a bare 401', async () => {
    deadSession();
    const resolve = vi.fn(async () => new Response('login'));
    expect((await runHook({ event: signedIn('/login'), resolve })).status).toBe(200);
    expect(resolve).toHaveBeenCalledOnce();
  });
  it('answers an API caller with a 401 JSON, not a redirect', async () => {
    deadSession();
    const response = await runHook({ event: signedIn('/api/notes/spelling'), resolve: vi.fn() });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Authentication required' });
  });
  it('keeps any other 401 (session belongs to another profile) an error, not a sign-out', async () => {
    sessionProof(401, 'Login session unavailable');
    await expect(runHook({ event: signedIn('/pos/sell'), resolve: vi.fn() })).rejects.toMatchObject(
      {
        status: 401,
        body: { message: 'Login session unavailable' },
      },
    );
    expect(mocks.clearSession).not.toHaveBeenCalled();
  });
  it('still fails loudly on any other session-proof error', async () => {
    sessionProof(503, 'Session proof unavailable');
    await expect(runHook({ event: signedIn('/pos/sell'), resolve: vi.fn() })).rejects.toMatchObject(
      {
        status: 503,
      },
    );
    expect(mocks.clearSession).not.toHaveBeenCalled();
  });
});

describe('AI usage scope (spec 043 chokepoint)', () => {
  it('carries the org and the signed-in mark for a route that never calls getTenantCtx', async () => {
    mocks.identity.mockResolvedValue({ locals: { user, tenantCtx: ctx }, bypassGate: false });
    let seen: ReturnType<typeof currentAiUsageScope>;
    const resolve = vi.fn(async () => {
      seen = currentAiUsageScope();
      return new Response('ok');
    });
    await runHook({ event: event('/api/notes/spelling'), resolve });
    expect(resolve).toHaveBeenCalledOnce();
    expect(seen!).toMatchObject({ orgId: 'member-org', authenticated: true });
  });
  it('leaves an anonymous request unauthenticated with no org', async () => {
    mocks.identity.mockResolvedValue({ locals: {}, bypassGate: false });
    let seen: ReturnType<typeof currentAiUsageScope>;
    const resolve = vi.fn(async () => {
      seen = currentAiUsageScope();
      return new Response('ok');
    });
    await runHook({ event: event('/api/jobs/tick', 'GET'), resolve });
    expect(seen!).toMatchObject({ orgId: null });
    expect(seen!.authenticated).toBeFalsy();
  });
});

describe('identity output through the actual hook and server POST', () => {
  it.each(['user', 'admin'] as const)(
    'denies verified %s without a tenant before persistence',
    async (role) => {
      mocks.identity.mockResolvedValue({ locals: { user: { ...user, role } }, bypassGate: false });
      await expect(post()).rejects.toMatchObject({ status: 403 });
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(mocks.globalOrg).not.toHaveBeenCalled();
    },
  );
  it('denies a localized no-tenant server mutation', async () => {
    await expect(post('/es/api/servers')).rejects.toMatchObject({ status: 403 });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it.each(['user', 'admin'] as const)('preserves explicit resolved tenant for %s', async (role) => {
    mocks.identity.mockResolvedValue({
      locals: { user: { ...user, role }, tenantCtx: ctx },
      bypassGate: false,
    });
    expect((await post()).status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalledWith(ctx, expect.any(Object), user.id);
    expect(mocks.globalOrg).not.toHaveBeenCalled();
  });
  it('preserves anonymous server authentication denial without tenant lookup', async () => {
    mocks.identity.mockResolvedValue({ locals: {}, bypassGate: false });
    await expect(post()).rejects.toMatchObject({ status: 401 });
    expect(mocks.globalOrg).not.toHaveBeenCalled();
  });
  it.each([
    '/join',
    '/join?token=synthetic',
    '/api/join-requests',
    '/api/active-org',
    '/api/registry/catalog',
    '/api/marketplace/agents',
    '/api/internal/synthetic',
    '/api/jobs/tick',
    '/api/scheduling/public/acme-clinic/slots',
    '/api/auth/password-login',
  ])('dispatches %s without inventing authority', async (path) => {
    const resolve = vi.fn(async (ev: RequestEvent) => {
      expect(ev.locals.tenantCtx).toBeUndefined();
      return new Response('handler-owned authorization');
    });
    expect((await runHook({ event: event(path), resolve })).status).toBe(200);
    expect(resolve).toHaveBeenCalledOnce();
    expect(mocks.globalOrg).not.toHaveBeenCalled();
  });
  it.each(['GET', 'POST'])(
    'preserves %s invite enrollment dispatch without a tenant',
    async (method) => {
      const resolve = vi.fn(async (ev: RequestEvent) => {
        expect(ev.locals.tenantCtx).toBeUndefined();
        return new Response('invite-handler');
      });
      expect(
        (await runHook({ event: event('/join?token=synthetic', method), resolve })).status,
      ).toBe(200);
      expect(resolve).toHaveBeenCalledOnce();
      expect(mocks.globalOrg).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    'denies unexempted no-tenant API (authenticated=%s)',
    async (authenticated) => {
      mocks.identity.mockResolvedValue({
        locals: authenticated ? { user } : {},
        bypassGate: false,
      });
      const resolve = vi.fn();
      const response = await runHook({ event: event('/api/crm/contacts'), resolve });
      expect(response.status).toBe(authenticated ? 403 : 401);
      expect(resolve).not.toHaveBeenCalled();
    },
  );
  it('does not exempt descendants of the organization switch endpoint', async () => {
    const resolve = vi.fn();
    const response = await runHook({ event: event('/api/active-org/unregistered'), resolve });
    expect(response.status).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
  });

  // Adversarial regression for 09-SOURCE-VERIFICATION.md SV-01 on the merged
  // tree (master's #208/#210 hooks + the 09-03 controls): the strongest caller —
  // a verified ADMIN carrying an orgId hint for someone else's organization but
  // no resolved membership — must be refused rather than handed authority over
  // the org it named (or over the first global organization the old fallback
  // would have selected).
  it('refuses an admin with a foreign orgId hint and no membership', async () => {
    mocks.identity.mockResolvedValue({
      locals: { user: { ...user, role: 'admin' }, orgId: 'victim-org' },
      bypassGate: false,
    });
    const seen: RequestEvent[] = [];
    await expect(
      runHook({
        event: event('/api/servers'),
        resolve: async (ev) => {
          seen.push(ev);
          return POST(ev);
        },
      }),
    ).rejects.toMatchObject({ status: 403 });
    // No fabricated tenant reached the handler, from the hint or from a lookup.
    for (const ev of seen) expect(ev.locals.tenantCtx).toBeUndefined();
    expect(mocks.globalOrg).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('keeps the write capability gate for a resolved tenant', async () => {
    mocks.identity.mockResolvedValue({ locals: { user, tenantCtx: ctx }, bypassGate: false });
    mocks.writeCap.mockReturnValue({ module: 'crm', action: 'create' });
    const resolve = vi.fn();
    expect((await runHook({ event: event('/api/crm/contacts'), resolve })).status).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.hasCap).toHaveBeenCalled();
  });

  it.each([
    ['/api/scheduling/links', false],
    ['/api/scheduling/links', true],
    ['/api/scheduling/event-types', false],
    ['/api/scheduling/event-types', true],
  ] as const)(
    'uses the real collection POST edit mapping for %s (edit=%s)',
    async (path, hasEdit) => {
      const actual = await vi.importActual<typeof import('$server/services/rbac.service')>(
        '$server/services/rbac.service',
      );
      mocks.writeCap.mockImplementation(actual.apiWriteCapability);
      mocks.identity.mockResolvedValue({ locals: { user, tenantCtx: ctx }, bypassGate: false });
      mocks.hasCap.mockImplementation(
        async (_locals: unknown, module: string, action: string) =>
          module === 'scheduling' &&
          (action === 'edit' ? hasEdit : ['manage', 'create'].includes(action)),
      );
      const resolve = vi.fn(async () => new Response('accepted by central hook'));
      const response = await runHook({ event: event(path), resolve });
      expect(response.status).toBe(hasEdit ? 200 : 403);
      expect(resolve).toHaveBeenCalledTimes(hasEdit ? 1 : 0);
      expect(mocks.hasCap).toHaveBeenCalledWith(expect.anything(), 'scheduling', 'edit');
    },
  );

  it.each([
    ['crm_contact', { crm: 'edit', projects: 'view' }, 200, true],
    ['sales_order', { crm: 'edit', projects: 'view' }, 403, true],
    ['crm_contact', { crm: 'view', projects: 'edit' }, 403, false],
  ] as const)(
    'reassigns %s in My Work with %o: %i (route reached: %s)',
    async (docType, grants, status, reached) => {
      const actual = await vi.importActual<typeof import('$server/services/rbac.service')>(
        '$server/services/rbac.service',
      );
      const can = (module: string, action: string) =>
        (grants as Record<string, string>)[module] === action;
      mocks.writeCap.mockImplementation(actual.apiWriteCapability);
      mocks.identity.mockResolvedValue({ locals: { user, tenantCtx: ctx }, bypassGate: false });
      mocks.hasCap.mockImplementation(async (_l: unknown, module: string, action: string) =>
        can(module, action),
      );
      mocks.requireCap.mockImplementation(async (_l: unknown, module: string, action: string) => {
        if (!can(module, action)) throw error(403, `${module}: ${action} required`);
      });
      mocks.reassign.mockResolvedValue('ok');
      const input = event('/api/work/reassign', 'PATCH');
      input.request = new Request(input.url, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ docType, docId: 'fixture-doc', newOwner: 'colleague' }),
      });
      const resolve = vi.fn(async (ev: RequestEvent) =>
        reassignWork(ev as Parameters<typeof reassignWork>[0]),
      );
      const answer = await Promise.resolve(runHook({ event: input, resolve })).catch(
        (e: { status: number }) => e,
      );
      expect(answer.status).toBe(status);
      expect(resolve).toHaveBeenCalledTimes(reached ? 1 : 0);
      expect(mocks.reassign).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    },
  );

  it('passes the write gate when the role holds an anyOf alternative', async () => {
    mocks.identity.mockResolvedValue({ locals: { user, tenantCtx: ctx }, bypassGate: false });
    mocks.writeCap.mockReturnValue({
      module: 'crm',
      action: 'create',
      anyOf: [{ module: 'pos', action: 'create' }],
    });
    mocks.hasCap.mockImplementation(async (_l: unknown, module: string) => module === 'pos');
    const resolve = vi.fn(async () => new Response('ok'));
    expect((await runHook({ event: event('/api/crm/parties'), resolve })).status).toBe(200);
    expect(resolve).toHaveBeenCalled();
    expect(mocks.hasCap).toHaveBeenCalledWith(expect.anything(), 'crm', 'create');
    expect(mocks.hasCap).toHaveBeenCalledWith(expect.anything(), 'pos', 'create');
  });
});

describe('marketplace cron through the real application hook', () => {
  it.each([undefined, 'Bearer wrong', 'Bearer synthetic-marketplace-cron'])(
    'reaches its own bearer guard without session or tenant (%s)',
    async (authorization) => {
      mocks.identity.mockResolvedValue({ locals: {}, bypassGate: false });
      mocks.marketplaceSync.mockResolvedValue({
        status: 'not_due',
        synced: 0,
        failed: 0,
        errors: [],
        continuation: false,
      });
      const input = event('/api/marketplace/sync/tick', 'GET');
      if (authorization) input.request.headers.set('authorization', authorization);
      const resolve = vi.fn(async (ev: RequestEvent) => marketplaceTick(ev));
      const result = runHook({ event: input, resolve });
      if (authorization === 'Bearer synthetic-marketplace-cron') {
        expect((await result).status).toBe(200);
        expect(mocks.marketplaceSync).toHaveBeenCalledOnce();
      } else {
        await expect(result).rejects.toMatchObject({ status: 401 });
        expect(mocks.marketplaceSync).not.toHaveBeenCalled();
      }
      expect(resolve).toHaveBeenCalledOnce();
      expect(mocks.globalOrg).not.toHaveBeenCalled();
    },
  );
  it('preserves the manual sync handler authentication through public marketplace dispatch', async () => {
    mocks.identity.mockResolvedValue({ locals: {}, bypassGate: false });
    const resolve = vi.fn(async (ev: RequestEvent) => marketplaceManualSync(ev));
    await expect(runHook({ event: event('/api/marketplace/sync'), resolve })).rejects.toMatchObject(
      { status: 401 },
    );
    expect(resolve).toHaveBeenCalledOnce();
    expect(mocks.marketplaceSync).not.toHaveBeenCalled();
  });
});

describe('plan operation cache and central capability boundaries', () => {
  const operationId = '60000000-0000-4000-8000-000000000001';
  it.each([false, true])(
    'marks early identity denial private and no-store (authenticated=%s)',
    async (authenticated) => {
      mocks.identity.mockResolvedValue({
        locals: authenticated ? { user } : {},
        bypassGate: false,
      });
      const input = event(`/api/pos/plans/operations/${operationId}`, 'GET');
      const resolve = vi.fn();
      const response = await runHook({ event: input, resolve });
      expect(response.status).toBe(authenticated ? 403 : 401);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(input.setHeaders).toHaveBeenCalledExactlyOnceWith({
        'cache-control': 'private, no-store',
      });
      expect(resolve).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    'routes explicit cancellation through create authority (create=%s)',
    async (allowed) => {
      const actual = await vi.importActual<typeof import('$server/services/rbac.service')>(
        '$server/services/rbac.service',
      );
      mocks.writeCap.mockImplementation(actual.apiWriteCapability);
      mocks.identity.mockResolvedValue({ locals: { user, tenantCtx: ctx }, bypassGate: false });
      mocks.hasCap.mockImplementation(
        async (_locals: unknown, module: string, action: string) =>
          module === 'pos' && action === 'create' && allowed,
      );
      const input = event(`/api/pos/plans/operations/${operationId}/cancel`);
      const resolve = vi.fn(async () => new Response('cancel receipt'));
      const response = await runHook({ event: input, resolve });
      expect(response.status).toBe(allowed ? 200 : 403);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(resolve).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(mocks.hasCap).toHaveBeenCalledWith(expect.anything(), 'pos', 'create');
      expect(actual.apiWriteCapability(`/api/pos/plans/${operationId}/cancel`, 'POST')).toEqual({
        module: 'pos',
        action: 'edit',
      });
      expect(
        actual.apiWriteCapability(`/api/pos/plans/operations/${operationId}/cancel/extra`, 'POST'),
      ).toEqual({ module: 'pos', action: 'edit' });
    },
  );
  it('installs no-store before a localized route throws and preserves the original error', async () => {
    mocks.identity.mockResolvedValue({ locals: { user, tenantCtx: ctx }, bypassGate: false });
    mocks.hasCap.mockImplementation(
      async (_locals: unknown, module: string, action: string) =>
        module === 'pos' && action === 'view',
    );
    const input = event(`/es/api/pos/plans/operations/${operationId}`, 'GET');
    const failure = { status: 404, body: { message: 'Not found' } };
    await expect(
      runHook({
        event: input,
        resolve: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(mocks.hasCap).toHaveBeenCalledWith(expect.anything(), 'pos', 'view');
    expect(input.setHeaders).toHaveBeenCalledExactlyOnceWith({
      'cache-control': 'private, no-store',
    });
  });
});

describe('spec 037 nav-instance guards (target path + page grant + floor)', () => {
  async function page(path: string, routeId = '/(app)/[...rest]') {
    mocks.identity.mockResolvedValue({
      locals: { user, tenantCtx: ctx, orgKind: 'business' },
      bypassGate: false,
    });
    const input = event(path, 'GET');
    (input as { route: { id: string } }).route = { id: routeId };
    const resolve = vi.fn(async () => new Response('ok'));
    try {
      const res = await runHook({ event: input, resolve });
      return { status: res.status, resolved: resolve.mock.calls.length > 0 };
    } catch (e) {
      if (!(e as { status?: number }).status) throw e;
      return { status: (e as { status: number }).status, resolved: false };
    }
  }
  const sell = '/es/staff/sell~k3x9q2';

  it('granted page + floor: 200', async () => {
    mocks.perms.mockReturnValue(['page:k3x9q2:view', 'pos:view', 'pos:create']);
    expect(await page(sell)).toEqual({ status: 200, resolved: true });
  });
  it('no page grant: 404', async () => {
    mocks.perms.mockReturnValue(['pos:view', 'pos:create']);
    expect((await page(sell)).status).toBe(404);
  });
  it('floor missing: 403, lifted when pos is dataset-enforced', async () => {
    mocks.perms.mockReturnValue(['page:k3x9q2:view']);
    expect((await page(sell)).status).toBe(403);
    mocks.enforced.list = ['pos'];
    expect(await page(sell)).toEqual({ status: 200, resolved: true });
  });
  it('page grant does not skip a stricter policy on a deeper path', async () => {
    mocks.enforced.list = ['pos']; // floor lifted: only the page grant + route policy remain
    mocks.perms.mockReturnValue(['page:k3x9q2:view']);
    expect(await page(sell)).toEqual({ status: 200, resolved: true });
    // /pos/sell/<rest> is governed by its own (POS) rule, not /pos/sell's exact override.
    expect((await page(`${sell}/x`)).resolved).toBe(false);
  });
  it('module toggled off: 404', async () => {
    mocks.perms.mockReturnValue(['page:k3x9q2:view', 'pos:view', 'pos:create']);
    mocks.moduleStates.mockReturnValue({ pos: false });
    expect((await page(sell)).status).toBe(404);
  });
  it('moved main: page string alone passes, none 404', async () => {
    mocks.perms.mockReturnValue(['page:a1b2c3:view', 'pos:view']);
    expect((await page('/es/appointments/new~a1b2c3')).resolved).toBe(true);
    mocks.perms.mockReturnValue(['pos:view']);
    expect((await page('/es/appointments/new~a1b2c3')).status).toBe(404);
  });
  it('non-instance unknown path is unchanged (kit 404s later)', async () => {
    mocks.perms.mockReturnValue([]);
    expect((await page('/es/staff/nothing', '/(app)/[...rest]')).resolved).toBe(true);
  });
  it('canonical path unchanged; explicit page row decides', async () => {
    mocks.perms.mockReturnValue(['pos:view', 'pos:create']);
    expect(await page('/es/pos/sell')).toEqual({ status: 200, resolved: true });
    mocks.explicit.mockReturnValue(false);
    expect((await page('/es/pos/sell')).status).toBe(403);
    mocks.perms.mockReturnValue([]);
    mocks.explicit.mockReturnValue(true);
    expect((await page('/es/pos/sell')).resolved).toBe(true);
  });
});

describe('a page the role may not view sends the member Home with a notice', () => {
  const HOME = '/es/home?notice=no-access';
  type Visit = {
    method?: string;
    data?: boolean;
    accept?: string;
    org?: boolean;
    route?: string;
    supabaseId?: string;
  };
  /** One browser request: a document by default, `data` = client navigation or an invalidation. */
  async function visit(path: string, opts: Visit = {}) {
    const { method = 'GET', data = false, accept = 'text/html', org = true } = opts;
    mocks.identity.mockResolvedValue({
      locals: {
        user: { ...user, supabaseId: opts.supabaseId ?? user.supabaseId },
        ...(org ? { tenantCtx: ctx, orgKind: 'business' } : {}),
      },
      bypassGate: false,
    });
    const input = event(path, method);
    input.request.headers.set('accept', accept);
    Object.assign(input, {
      isDataRequest: data,
      route: { id: opts.route ?? `/(app)${path.replace(/^\/es/, '')}` },
    });
    const resolve = vi.fn(async () => new Response('ok'));
    try {
      const res = (await runHook({ event: input, resolve })) as Response;
      return { status: res.status, location: res.headers.get('location'), locals: input.locals };
    } catch (e) {
      const { status, location = null } = e as { status?: number; location?: string | null };
      if (!status) throw e;
      expect(resolve).not.toHaveBeenCalled(); // the page never loaded: no denied data was read
      return { status, location, locals: input.locals };
    }
  }
  beforeEach(() => {
    mocks.perms.mockReturnValue(['crm:view']);
    mocks.explicit.mockReturnValue(undefined);
  });

  it('typed link or bookmark', async () => {
    expect(await visit('/es/overview')).toMatchObject({ status: 303, location: HOME });
    expect(await visit('/es/pos/sell')).toMatchObject({ status: 303, location: HOME });
  });
  it('client-side navigation, and the reload of the open page after an organization switch', async () => {
    const refused = await visit('/es/overview', { data: true, accept: '*/*' });
    expect(refused).toMatchObject({ status: 303, location: HOME });
    mocks.perms.mockReturnValue(['overview:view']);
    expect((await visit('/es/overview', { data: true, accept: '*/*' })).status).toBe(200);
  });
  it('an explicit page rule that denies', async () => {
    mocks.perms.mockReturnValue(['pos:view', 'pos:create']);
    mocks.explicit.mockReturnValue(false);
    expect(await visit('/es/pos/sell')).toMatchObject({ status: 303, location: HOME });
  });
  it('a saved landing page the role may not open ends at Home, and Home opens', async () => {
    mocks.prefs.mockResolvedValue({ landingPage: '/overview', locale: { tag: 'es' } });
    const landing = (await visit('/', { route: '/(app)', supabaseId: 'landing-member' })).location!;
    expect(landing).toBe('/es/overview');
    const next = (await visit(landing)).location!;
    expect(next).toBe(HOME);
    expect((await visit(next, { route: '/(app)/home' })).status).toBe(200);
  });
  it('Home never redirects to itself, whatever refuses it', async () => {
    mocks.explicit.mockReturnValue(false);
    const home = await visit('/es/home');
    expect(home).toMatchObject({ status: 403, location: null });
    expect(home.locals.deniedHome).toBeUndefined();
  });
  it('form actions, plain fetches and APIs keep their 403', async () => {
    expect(await visit('/es/overview', { method: 'POST' })).toMatchObject({
      status: 403,
      location: null,
    });
    expect(await visit('/es/overview', { accept: '*/*' })).toMatchObject({
      status: 403,
      location: null,
    });
    mocks.hasCap.mockResolvedValue(false);
    const api = await visit('/api/crm/contacts', { route: '/api/crm/contacts' });
    expect(api).toMatchObject({ status: 403, location: null });
    expect(api.locals.deniedHome).toBeUndefined();
  });
  it('a member of no organization keeps the existing screen', async () => {
    const r = await visit('/es/overview', { org: false });
    expect(r.location).toBeNull();
    expect(r.locals.deniedHome).toBeUndefined();
  });
});

// Spec 043 S3: the module guard resolves the UI entitlements once and 404s plan-gated pages.
describe('plan-gated pages through the module guard', () => {
  async function open(path: string) {
    mocks.identity.mockResolvedValue({
      locals: { user, tenantCtx: ctx, orgKind: 'business' },
      bypassGate: false,
    });
    mocks.perms.mockReturnValue([
      'marketplace:view',
      'marketplace.dashboard:view',
      'crm:view',
      'crm.dashboard:view',
      'users:manage',
    ]);
    const input = event(path, 'GET');
    (input as { route: { id: string } }).route = { id: '/(app)/x' };
    const resolve = vi.fn(async () => new Response('ok'));
    try {
      await runHook({ event: input, resolve });
      return { status: resolve.mock.calls.length ? 200 : 0, locals: input.locals };
    } catch (e) {
      if (!(e as { status?: number }).status) throw e;
      return { status: (e as { status: number }).status, locals: input.locals };
    }
  }
  const FULL = ['ai', 'ai.chat', 'ai.proactive', 'marketplace'];

  it('flag off, no plan row: everything visible', async () => {
    const r = await open('/es/marketplace');
    expect(r.status).toBe(200);
    expect(r.locals.entitlements).toEqual({ plan: 'base', features: FULL });
  });
  it('flag off: a DB that never answers does not delay the guard (zero plan I/O)', async () => {
    mocks.planRows.mockReturnValue(new Promise(() => {}));
    const r = await open('/es/marketplace');
    expect(r.status).toBe(200);
    expect(r.locals.entitlements?.features).toEqual(FULL);
    expect(mocks.planRows).not.toHaveBeenCalled();
  });
  it('flag off, lookup error: everything visible', async () => {
    mocks.planRows.mockRejectedValue(new Error('db down'));
    expect((await open('/es/marketplace')).status).toBe(200);
  });
  it('flag on, Base: AI pages 404, features empty, other pages open', async () => {
    mocks.cronEnv.ENTITLEMENTS_ENFORCED = 'true';
    const r = await open('/es/marketplace');
    expect(r.status).toBe(404);
    expect(r.locals.entitlements).toEqual({ plan: 'base', features: [] });
    expect((await open('/es/crm')).status).toBe(200);
  });
  it('flag on, Premium: AI pages open', async () => {
    mocks.cronEnv.ENTITLEMENTS_ENFORCED = 'true';
    mocks.planRows.mockResolvedValue([{ kind: 'business', plan_key: 'premium' }]);
    expect((await open('/es/marketplace')).status).toBe(200);
  });
  it('flag on, lookup error: everything visible (a paying org is never hidden by an outage)', async () => {
    mocks.cronEnv.ENTITLEMENTS_ENFORCED = 'true';
    mocks.planRows.mockRejectedValue(new Error('db down'));
    const r = await open('/es/marketplace');
    expect(r.status).toBe(200);
    expect(r.locals.entitlements?.features).toEqual(FULL);
  });

  it('flag on, Base: a landing page on an AI prefix falls back to /home (no 404 after login)', async () => {
    mocks.prefs.mockResolvedValue({ landingPage: '/agents/autonomous', locale: { tag: 'es' } });
    mocks.identity.mockResolvedValue({
      locals: { user, tenantCtx: ctx, orgKind: 'business' },
      bypassGate: false,
    });
    const at = async () => {
      const input = event('/', 'GET');
      (input as { route: { id: string } }).route = { id: '/(app)' };
      const res = (await runHook({ event: input, resolve: vi.fn() })) as Response;
      return res.headers.get('location');
    };
    expect(await at()).toBe('/es/agents/autonomous');
    mocks.cronEnv.ENTITLEMENTS_ENFORCED = 'true';
    expect(await at()).toBe('/es/home');
    mocks.planRows.mockResolvedValue([{ kind: 'business', plan_key: 'premium' }]);
    expect(await at()).toBe('/es/agents/autonomous');
  });

  it('an org with only Extras cannot open CRM but keeps Settings → Team and Home', async () => {
    mocks.orgAppsRows.mockResolvedValue([{ app: 'extras' }]);
    expect(await open('/es/crm')).toMatchObject({ status: 404, locals: { orgApps: ['extras'] } });
    expect((await open('/en/settings/team')).status).toBe(200);
    expect((await open('/es/home')).status).toBe(200);
    expect(mocks.orgAppsRows).toHaveBeenCalledTimes(3);
  });

  it.each(['empty', 'database error', 'service rejection'] as const)(
    'fails open and logs once per request when the app lookup returns %s',
    async (mode) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        if (mode === 'empty') mocks.orgAppsRows.mockResolvedValueOnce([]);
        if (mode === 'database error')
          mocks.orgAppsRows.mockRejectedValueOnce(new Error('DB down'));
        if (mode === 'service rejection')
          vi.mocked(listOrgApps).mockRejectedValueOnce(Error('down'));
        expect(await open('/en/crm')).toMatchObject({
          status: 200,
          locals: { orgApps: undefined },
        });
        expect(
          warn.mock.calls.filter(([message]) => String(message).startsWith('[org-apps]')),
        ).toEqual([
          [`[org-apps] ${mode === 'empty' ? 'empty' : 'unreadable'}`, { orgId: 'member-org' }],
        ]);
      } finally {
        warn.mockRestore();
      }
    },
  );
});
