import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const enforced = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock('$lib/permissions', async (orig) => ({
  ...(await orig<typeof import('$lib/permissions')>()),
  get DATASET_ENFORCED() {
    return enforced.list;
  },
}));

const requireOrgCapability = vi.fn();
const invalidateRbac = vi.fn();
const getCoreCtx = vi.fn();
const readNavConfig = vi.fn();
const writeNavConfig = vi.fn();
const loadPermissionsForUser = vi.fn();

vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability, invalidateRbac }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx }));
vi.mock('$server/services/nav-config.service', () => ({
  readNavConfig,
  writeNavConfig,
}));
vi.mock('$server/services/permissions.service', () => ({ loadPermissionsForUser }));

const config = await import('./config/+server');
const resolve = await import('./resolve/+server');

const doc = (over: Record<string, unknown> = {}, pageOver: Record<string, unknown> = {}) => ({
  version: 1,
  sections: [
    {
      id: 'st4ff1',
      slug: 'staff',
      label: 'Staff',
      pages: [
        {
          id: 'k3x9q2',
          kind: 'link',
          slug: 'sell',
          label: 'Sell',
          target: '/pos/sell',
          ...pageOver,
        },
      ],
      ...over,
    },
  ],
  builtinSections: {},
  builtin: {},
});

const loans = {
  id: 'loan01',
  kind: 'link',
  slug: 'qa-loans',
  label: 'Loans overview',
  target: '/home/loans-qa/22222222-2222-4222-8222-222222222222',
};

const menuRequest = {
  locals: {},
  url: new URL('http://localhost/api/nav/config'),
};

const put = (body: unknown, url = menuRequest.url, backend?: App.Locals['backend']) =>
  config.PUT!({
    locals: { backend },
    url,
    request: new Request(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as never);

const get = (path?: string) =>
  resolve.GET!({
    locals: { user: { id: 'u1', role: 'user' } },
    url: new URL(
      'http://localhost/api/nav/resolve' +
        (path === undefined ? '' : `?path=${encodeURIComponent(path)}`),
    ),
  } as never);

const perms = (...permissions: string[]) =>
  loadPermissionsForUser.mockResolvedValue({ permissions, roles: ['staff'] });

beforeEach(() => {
  vi.clearAllMocks();
  enforced.list = [];
  requireOrgCapability.mockResolvedValue(undefined);
  getCoreCtx.mockResolvedValue({ tenantId: 'org-a' });
  writeNavConfig.mockImplementation(async (_ctx, c) => c);
  readNavConfig.mockResolvedValue(doc());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('PUT /api/nav/config', () => {
  it('403s for a manager', async () => {
    requireOrgCapability.mockRejectedValue({ status: 403 });
    await expect(put(doc())).rejects.toMatchObject({ status: 403 });
    expect(writeNavConfig).not.toHaveBeenCalled();
  });

  it('rejects a structurally invalid body (uuid-shaped id)', async () => {
    await expect(
      put(doc({}, { id: '22222222-2222-4222-8222-222222222222' })),
    ).rejects.toMatchObject({
      status: 400,
    });
    expect(writeNavConfig).not.toHaveBeenCalled();
  });

  it.each([
    ['slug.reserved', doc({ slug: 'pos' })],
    ['target.invalid', doc({}, { target: '/pos' })],
    [
      'main.duplicate',
      doc({
        pages: [
          { id: 'aaaaaa', kind: 'main', slug: 'a', label: 'A', target: '/pos/sell' },
          { id: 'bbbbbb', kind: 'main', slug: 'b', label: 'B', target: '/pos/sell' },
        ],
      }),
    ],
    [
      'id.invalid',
      doc({
        id: 'st4ff1',
        pages: [{ id: 'st4ff1', kind: 'link', slug: 'a', label: 'A', target: '/pos/sell' }],
      }),
    ],
  ])('400s with %s', async (code, body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe('invalid_nav_config');
    expect(json.issues.map((i: { code: string }) => i.code)).toContain(code);
    expect(writeNavConfig).not.toHaveBeenCalled();
  });

  it('round-trips a valid document, prunes orphan rules and busts rbac', async () => {
    const res = await put(doc());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(doc());
    expect(writeNavConfig).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'org-a' }),
      doc(),
      false,
    );
    expect(invalidateRbac).toHaveBeenCalledWith('org-a');
  });

  it.each([false, true])(
    'saves the ordinary menu when a Loans entry is stored (hidden: %s)',
    async (hidden) => {
      readNavConfig.mockResolvedValue({
        ...doc(),
        builtinSections: { home: [{ ...loans, ...(hidden ? { hidden: true } : {}) }] },
      });
      const response = await config.GET!(menuRequest as never);
      const editable = await response.json();
      editable.sections[0].label = 'Updated staff';
      const saved = await put(editable);
      expect(saved.status, await saved.clone().text()).toBe(200);
      expect(await saved.json()).toMatchObject({ sections: [{ label: 'Updated staff' }] });
    },
  );

  it('rejects a submitted runtime target even when its page and menu IDs are known', async () => {
    const response = await put({ ...doc(), builtinSections: { home: [loans] } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ issues: [{ code: 'target.invalid' }] });
    expect(writeNavConfig).not.toHaveBeenCalled();
  });

  it.each(['localhost', 'loans-review.ts.net'])(
    'preserves server-owned menu entries when saving from %s on the fixture backend',
    async (hostname) => {
      vi.stubEnv('SUPABASE_DB_URL', 'postgresql://127.0.0.1:54422/loans_pack_qa');
      const url = new URL(`http://${hostname}/api/nav/config`);
      expect((await put(doc(), url, 'dev')).status).toBe(200);
      expect(writeNavConfig).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'org-a' }),
        doc(),
        true,
      );
    },
  );

  it('does not select fixture preservation on a non-DEV backend', async () => {
    vi.stubEnv('SUPABASE_DB_URL', 'postgresql://127.0.0.1:54422/loans_pack_qa');
    expect((await put(doc(), menuRequest.url, 'prd')).status).toBe(200);
    expect(writeNavConfig).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'org-a' }),
      doc(),
      false,
    );
  });

  it('still answers 200 for a committed document when permission invalidation fails', async () => {
    invalidateRbac.mockRejectedValueOnce(new Error('cache down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await put(doc());
    expect(res.status).toBe(200);
    expect(invalidateRbac).toHaveBeenCalledWith('org-a');
    warn.mockRestore();
  });
});

describe('GET /api/nav/resolve', () => {
  it('resolves a granted instance and keeps the prefix', async () => {
    perms('page:k3x9q2:view', 'pos:view');
    const res = await get('/staff/sell~k3x9q2/abc');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      prefix: '/staff/sell~k3x9q2',
      target: '/pos/sell',
      id: 'k3x9q2',
    });
  });

  it('404s without the page string', async () => {
    perms('pos:view');
    expect((await get('/staff/sell~k3x9q2')).status).toBe(404);
  });

  it('403s when the module floor is missing while 039 does not guard the module', async () => {
    perms('page:k3x9q2:view');
    const res = await get('/staff/sell~k3x9q2');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
  });

  it('skips the floor once the module is dataset-enforced', async () => {
    enforced.list = ['pos'];
    perms('page:k3x9q2:view');
    expect((await get('/staff/sell~k3x9q2')).status).toBe(200);
  });

  it('404s for an unknown id, //evil and a missing path', async () => {
    perms('page:k3x9q2:view', 'pos:view');
    expect((await get('/staff/sell~zzzzzz')).status).toBe(404);
    expect((await get('//evil')).status).toBe(404);
    expect((await get()).status).toBe(404);
  });
});
