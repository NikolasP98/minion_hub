import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DELETE as deleteGroup } from '../../flow-groups/[id]/+server';
import { POST as reconcile } from '../reconcile/+server';
import { GET, PUT } from './+server';

const ctx = vi.hoisted(() => ({ tenantId: 'tenant-a' }));
vi.mock('$server/auth/authorize', () => ({ requireAuth: () => ({ id: 'fixture' }) }));
vi.mock('$server/auth/tenant-ctx', () => ({ getTenantCtx: async () => ctx }));
vi.mock('$server/services/user-preferences.service', () => ({
  getUserPreferences: vi.fn(),
  upsertUserPreference: vi.fn(),
}));
vi.mock('$server/auth/flows-ctx', () => ({ getFlowsCtx: async () => ctx }));
vi.mock('@minion-stack/cache', () => ({
  invalidateTags: vi.fn(),
  tags: { tenantDomain: vi.fn() },
}));
let pg: PGlite;
let db: ReturnType<typeof drizzle>;
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_ctx: unknown, fn: Parameters<typeof db.transaction>[0]) => db.transaction(fn),
}));

beforeAll(async () => {
  pg = new PGlite();
  db = drizzle(pg);
  await pg.exec(`
    CREATE TABLE flows (
      id text PRIMARY KEY, name text NOT NULL, nodes text NOT NULL DEFAULT '[]',
      edges text NOT NULL DEFAULT '[]', user_id text, tenant_id text, created_at bigint NOT NULL,
      updated_at bigint NOT NULL, active boolean NOT NULL DEFAULT false, config text NOT NULL DEFAULT '{}',
      group_id text
    );
    CREATE TABLE flow_groups (
      id text PRIMARY KEY, name text NOT NULL, user_id text, tenant_id text,
      created_at bigint NOT NULL, updated_at bigint NOT NULL, plugin_id text,
      disabled boolean NOT NULL DEFAULT false
    );
    INSERT INTO flows(id, name, tenant_id, created_at, updated_at)
    VALUES ('flow-a', 'First', 'tenant-a', 1, 1), ('flow-b', 'Other org', 'tenant-b', 1, 1);
  `);
});
afterAll(async () => pg.close());

const event = (id: string, body?: Record<string, unknown>) =>
  ({
    params: { id },
    locals: {},
    request: new Request(
      `https://example.invalid/api/flows/${id}`,
      body
        ? { method: 'PUT', headers: { 'x-hub-flow-org': 'tenant-a' }, body: JSON.stringify(body) }
        : undefined,
    ),
  }) as Parameters<typeof PUT>[0];

it('returns actual committed numeric versions and rejects a competing stale write', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(4);
  try {
    const first = await PUT(event('flow-a', { name: 'Second', expectedUpdatedAt: 1 }));
    expect(await first.json()).toEqual({
      ok: true,
      name: 'Second',
      previousUpdatedAt: 1,
      updatedAt: 4,
    });
    const second = await PUT(event('flow-a', { name: 'Third', expectedUpdatedAt: 4 }));
    expect(await second.json()).toEqual({
      ok: true,
      name: 'Third',
      previousUpdatedAt: 4,
      updatedAt: 5,
    });
    await expect(
      PUT(event('flow-a', { name: 'Competing', expectedUpdatedAt: 4 })),
    ).rejects.toMatchObject({
      status: 409,
      body: { code: 'flow_version_conflict' },
    });
    await expect(
      PUT(event('flow-b', { name: 'Wrong tenant', expectedUpdatedAt: 1 })),
    ).rejects.toMatchObject({
      status: 404,
    });
    const saved = await GET(event('flow-a'));
    expect(await saved.json()).toMatchObject({ flow: { name: 'Third', updatedAt: 5 } });
  } finally {
    clock.mockRestore();
  }
});

it.each(['delete group', 'reconcile'])(
  '%s cannot resurrect a stale graph token on a fixed clock',
  async (mode) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
    const id = mode === 'delete group' ? 'delete-fixture' : 'reconcile-fixture';
    try {
      await pg.exec(`
      INSERT INTO flow_groups(id,name,tenant_id,created_at,updated_at,plugin_id)
      VALUES ('manual','Manual','tenant-a',1,1,NULL),('plugin','Fixture','tenant-a',1,1,'fixture');
      INSERT INTO flows(id,name,tenant_id,created_at,updated_at,group_id,config)
      VALUES ('delete-fixture','Manual flow','tenant-a',1,1,'manual','{}'),
             ('reconcile-fixture','Plugin flow','tenant-a',1,1,NULL,'{"source":{"pluginId":"fixture","templateId":"example"}}');
    `);
      const external = await PUT(event(id, { nodes: [{ id: 'external' }], expectedUpdatedAt: 1 }));
      expect(await external.json()).toMatchObject({ updatedAt: 2 });
      if (mode === 'delete group') {
        const response = await deleteGroup({ params: { id: 'manual' }, locals: {} } as Parameters<
          typeof deleteGroup
        >[0]);
        expect(response.status).toBe(200);
      } else {
        const request = new Request('https://example.invalid/api/flows/reconcile', {
          method: 'POST',
          body: JSON.stringify({
            plugins: [
              { pluginId: 'fixture', displayName: 'Fixture', enabled: true, templates: [] },
            ],
          }),
        });
        const response = await reconcile({ locals: {}, request } as Parameters<
          typeof reconcile
        >[0]);
        expect(await response.json()).toMatchObject({ flowsReassigned: 1 });
      }
      await expect(
        PUT(event(id, { nodes: [{ id: 'stale' }], expectedUpdatedAt: 1 })),
      ).rejects.toMatchObject({
        status: 409,
        body: { code: 'flow_version_conflict' },
      });
      const { rows } = await pg.query(
        'select updated_at, nodes, group_id from flows where id = $1',
        [id],
      );
      expect(rows).toEqual([
        {
          updated_at: 3,
          nodes: '[{"id":"external"}]',
          group_id: mode === 'delete group' ? null : 'plugin',
        },
      ]);
    } finally {
      await pg.exec(
        "DELETE FROM flows WHERE id IN ('delete-fixture','reconcile-fixture'); DELETE FROM flow_groups",
      );
      clock.mockRestore();
    }
  },
);

it('keeps the legacy unversioned active-only and legacy detail wire modes compatible', async () => {
  await pg.exec(
    "INSERT INTO flows(id,name,tenant_id,created_at,updated_at) VALUES ('legacy','Legacy','tenant-a',1,1)",
  );
  const activeOnly = await PUT(event('legacy', { active: true }));
  expect(activeOnly.status).toBe(200);
  const after = await GET(event('legacy'));
  expect(await after.json()).toMatchObject({
    flow: { active: true, name: 'Legacy', nodes: [], edges: [] },
  });
  const legacyGraph = await PUT(event('legacy', { nodes: [{ id: 'legacy' }] }));
  expect(legacyGraph.status).toBe(200);
});
