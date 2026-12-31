import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { CustomPageDocument } from '$lib/custom-pages/document';
import { isAppRouteBlocked } from '$lib/modules/route-guard';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  guard: vi.fn(),
  ctx: vi.fn(),
  view: vi.fn(),
  mask: vi.fn(),
  listModuleStates: vi.fn(),
  env: { PUBLIC_CUSTOM_PAGES_ENABLED: 'true' },
}));
vi.mock('$env/dynamic/public', () => ({ env: mocks.env }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: mocks.ctx, requireCoreCtx: mocks.ctx }));
vi.mock('$server/services/modules.service', () => ({
  listModuleStates: mocks.listModuleStates,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_scope: unknown, fn: (tx: unknown) => unknown) => fn({ execute: mocks.execute }),
}));
vi.mock('$server/services/rbac.service', () => ({
  requireOrgCapability: mocks.guard,
  hasOrgCapability: mocks.view,
  resolveOwnerScope: () => ({ scoped: false }),
  shouldMaskSensitive: mocks.mask,
}));

import { POST } from './[id]/+server';
import { GET as gatewayPages } from '../gateway/pages/+server';
import { HUB_ROUTE_MAP, HUB_NOTABLE_PARAMS } from '../gateway/_shared/hub-route-map';
import { actions, load as collection } from '../../(app)/home/pages/+page.server';
import { load as loadPage } from '../../(app)/home/pages/[id]/+page.server';
import { load as loadLegacy } from '../../(app)/sandbox/+page.server';

const id = '8eacc103-ec4a-45b9-8d81-7985c1b97c70';
const actor = {
  user: { role: 'custom-manager', supabaseId: '86ebcb2c-b93e-4abe-adbe-8f85330f0ed3' },
};
const blank = {
  id,
  title: 'Catalog review',
  revision: 1,
  document: { components: [], actions: [] },
};
const draft: CustomPageDocument = {
  components: [
    { id: 'category', kind: 'select', label: 'Category', options: ['Supplies', 'Equipment'] },
    {
      id: 'products',
      kind: 'table',
      label: 'Products',
      dataset: 'finance.products',
      columns: ['code', 'category'],
      filter: { kind: 'filterEq', componentId: 'category', column: 'category' },
    },
    { id: 'refresh', kind: 'button', label: 'Refresh', actionId: 'read_products' },
  ],
  actions: [{ id: 'read_products', kind: 'dataset.read', tableId: 'products' }],
};
const saved = { ...blank, revision: 2, document: draft };
const dialect = new PgDialect();
const sqlAt = (index: number) => dialect.sqlToQuery(mocks.execute.mock.calls[index][0] as SQL);
function post(body: unknown, signal?: AbortSignal, mime = 'application/json') {
  return POST({
    locals: actor,
    params: { id },
    request: new Request('https://hub.example.test/api/custom-pages/' + id, {
      method: 'POST',
      headers: { 'content-type': mime },
      body: JSON.stringify(body),
      signal,
    }),
  } as unknown as Parameters<typeof POST>[0]);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.env.PUBLIC_CUSTOM_PAGES_ENABLED = 'true';
  mocks.view.mockResolvedValue(true);
  mocks.mask.mockResolvedValue(false);
  mocks.listModuleStates.mockResolvedValue({});
  mocks.ctx.mockResolvedValue({ db: {}, tenantId: 'fixture-a', profileId: actor.user.supabaseId });
});

describe('custom-page routes through actual storage/compiler functions', () => {
  it('keeps the preview routes and API away from storage until schema activation', async () => {
    mocks.env.PUBLIC_CUSTOM_PAGES_ENABLED = '';
    const routeContext = { kind: 'business' as const, moduleStates: {} };
    expect(isAppRouteBlocked('/home/pages/' + id, routeContext)).toBe(true);
    expect(isAppRouteBlocked('/sandbox', routeContext)).toBe(false);
    await expect(
      post({ kind: 'invoke', revision: 2, actionId: 'read_products' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      collection({ locals: actor } as unknown as Parameters<typeof collection>[0]),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      loadPage({ locals: actor, params: { id } } as unknown as Parameters<typeof loadPage>[0]),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      actions.default({ locals: actor } as unknown as Parameters<typeof actions.default>[0]),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.guard).not.toHaveBeenCalled();
    expect(mocks.ctx).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    const gateway = await gatewayPages({} as Parameters<typeof gatewayPages>[0]);
    const listing = await gateway.json();
    expect(listing).toEqual({
      pages: HUB_ROUTE_MAP.filter(([path]) => path !== '/home/pages').map(
        ([route, description]) => ({ route, description }),
      ),
      notableParams: HUB_NOTABLE_PARAMS,
    });
    expect(listing.pages).toEqual(
      expect.arrayContaining([expect.objectContaining({ route: '/sandbox' })]),
    );
    expect(listing.pages).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ route: '/home/pages' })]),
    );
  });

  it('creates a genuine blank revision and reopens it through the detail route', async () => {
    mocks.execute.mockResolvedValueOnce([blank]).mockResolvedValueOnce([blank]);
    const form = new FormData();
    form.set('title', ' Catalog review ');
    const event = {
      locals: actor,
      request: new Request('https://hub.example.test/home/pages', { method: 'POST', body: form }),
    } as unknown as Parameters<typeof actions.default>[0];
    await expect(actions.default(event)).rejects.toMatchObject({
      status: 303,
      location: '/en/home/pages/' + id,
    });
    expect(sqlAt(0).params).toEqual([
      'fixture-a',
      actor.user.supabaseId,
      'Catalog review',
      '{"components":[],"actions":[]}',
    ]);
    const data = await loadPage({
      locals: actor,
      params: { id },
      setHeaders: vi.fn(),
    } as unknown as Parameters<typeof loadPage>[0]);
    expect(data).toMatchObject({ page: blank });
    expect(mocks.guard).toHaveBeenCalledWith(actor, 'settings', 'manage');
    expect(sqlAt(1).params).toEqual(['fixture-a', id]);
  });

  it('gates list/action before touching org storage', async () => {
    mocks.guard.mockRejectedValue({ status: 403 });
    await expect(
      post({ kind: 'invoke', revision: 2, actionId: 'read_products' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      collection({ locals: actor } as unknown as Parameters<typeof collection>[0]),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.ctx).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('scopes foreign/missing UUIDs identically and rejects stale revisions before provider access', async () => {
    mocks.ctx.mockResolvedValueOnce({ db: {}, tenantId: 'fixture-b' });
    mocks.execute.mockResolvedValueOnce([]).mockResolvedValueOnce([saved]);
    const foreign = await post({ kind: 'invoke', revision: 2, actionId: 'read_products' });
    expect(foreign.status).toBe(404);
    expect(sqlAt(0).params).toEqual(['fixture-b', id]);
    const stale = await post({ kind: 'invoke', revision: 1, actionId: 'read_products' });
    expect(stale.status).toBe(409);
    expect(mocks.view).not.toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it('validates a draft without writing and commits through an org/page/revision CAS', async () => {
    mocks.execute
      .mockResolvedValueOnce([blank])
      .mockResolvedValueOnce([blank])
      .mockResolvedValueOnce([saved]);
    expect((await post({ kind: 'validate', revision: 1, document: draft })).status).toBe(200);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.view).not.toHaveBeenCalled();
    const applied = await post({ kind: 'commit', revision: 1, document: draft });
    await expect(applied.json()).resolves.toMatchObject({ kind: 'committed', page: saved });
    expect(sqlAt(2).sql).toMatch(/where org_id = \$2 and id = \$3::uuid and revision = \$4/);
    expect(sqlAt(2).params.slice(1)).toEqual(['fixture-a', id, 1]);
  });

  it('refuses a raced commit and never invents a successful post-write receipt', async () => {
    mocks.execute.mockResolvedValueOnce([blank]).mockResolvedValueOnce([]);
    expect((await post({ kind: 'commit', revision: 1, document: draft })).status).toBe(409);
  });

  it('resolves a committed action and queries only its target using the viewer', async () => {
    mocks.execute
      .mockResolvedValueOnce([saved])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ code: 'SU-01', category: 'Supplies' }]);
    const response = await post({ kind: 'invoke', revision: 2, actionId: 'read_products' });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    await expect(response.json()).resolves.toMatchObject({
      kind: 'rows',
      componentId: 'products',
      value: { rows: [{ code: 'SU-01', category: 'Supplies' }] },
    });
    expect(mocks.view).toHaveBeenCalledWith(actor, 'finance', 'view');
    expect(sqlAt(2).sql).toContain('from fin_products');
    expect(sqlAt(2).params).toEqual(['fixture-a', 200]);
  });

  it('refuses a disallowed dataset without letting the caller add query or identity parameters', async () => {
    const command = { kind: 'invoke', revision: 2, actionId: 'read_products' };
    expect((await post({ ...command, dataset: 'crm.contacts', orgId: 'fixture-b' })).status).toBe(
      400,
    );
    expect((await post(command, undefined, 'text/plain')).status).toBe(415);
    expect(mocks.execute).not.toHaveBeenCalled();
    mocks.execute.mockResolvedValueOnce([saved]);
    mocks.view.mockResolvedValue(false);
    const response = await post(command);
    expect(response.status).toBe(403);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it('keeps a shared table readable in one org and returns a typed 404 in another', async () => {
    mocks.listModuleStates.mockImplementation(async ({ tenantId }: { tenantId: string }) => ({
      finances: false,
      pos: tenantId === 'fixture-a',
    }));
    mocks.execute
      .mockResolvedValueOnce([saved])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ code: 'A-01', category: 'Supplies' }]);
    const command = { kind: 'load', revision: 2, componentId: 'products' };
    const allowed = await post(command);
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toMatchObject({
      value: { rows: [{ code: 'A-01', category: 'Supplies' }] },
    });
    expect(sqlAt(2).params).toContain('fixture-a');

    mocks.execute.mockClear();
    mocks.execute.mockResolvedValueOnce([saved]);
    mocks.ctx.mockResolvedValue({
      db: {},
      tenantId: 'fixture-b',
      profileId: actor.user.supabaseId,
    });
    const denied = await post(command);
    expect(denied.status).toBe(404);
    await expect(denied.json()).resolves.toEqual({ error: 'module_disabled' });
    // The off org looks up its page but runs no dataset query.
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(sqlAt(0).params).toContain('fixture-b');
  });

  it('rejects PII as a filter and masks permitted display fields for restricted viewers', async () => {
    const pii = structuredClone(draft);
    const table = pii.components.find((c) => c.kind === 'table');
    if (!table) throw new Error('missing table fixture');
    table.dataset = 'pos.tickets';
    table.columns = ['customer_name', 'total'];
    table.filter = { kind: 'filterEq', componentId: 'category', column: 'customer_name' };
    mocks.execute.mockResolvedValueOnce([blank]);
    expect((await post({ kind: 'validate', revision: 1, document: pii })).status).toBe(400);
    table.filter = undefined;
    mocks.mask.mockResolvedValue(true);
    mocks.execute
      .mockResolvedValueOnce([{ ...saved, document: pii }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ customer_name: 'Fixture contact', total: 130 }]);
    await expect(
      (await post({ kind: 'invoke', revision: 2, actionId: 'read_products' })).json(),
    ).resolves.toMatchObject({ value: { rows: [{ customer_name: '***', total: 130 }] } });
  });

  it('does not dispatch a provider read when the request is canceled during page resolution', async () => {
    const ac = new AbortController();
    mocks.execute.mockImplementationOnce(async () => {
      ac.abort();
      return [saved];
    });
    expect(
      (await post({ kind: 'invoke', revision: 2, actionId: 'read_products' }, ac.signal)).status,
    ).toBe(499);
    expect(mocks.view).not.toHaveBeenCalled();
  });

  it('preserves the legacy browser load and its bytes without using the new store', async () => {
    const elements = [
      { id: 'legacy-filter', page: 'default', spec: { type: 'filter' }, position: 0 },
      {
        id: 'legacy-code',
        page: 'default',
        spec: null,
        html: '<p>Fixture</p>\n',
        css: '',
        js: '/* fixture */\n',
        position: 1,
      },
    ];
    const wiring = { publishers: [], blocks: {}, duplicates: [] };
    const fetcher = vi.fn(async () => Response.json({ elements, wiring }));
    await expect(
      loadLegacy({
        locals: actor,
        fetch: fetcher,
      } as unknown as Parameters<typeof loadLegacy>[0]),
    ).resolves.toEqual({ elements, wiring });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/sandbox/elements', {
      headers: { accept: 'application/json' },
    });
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
