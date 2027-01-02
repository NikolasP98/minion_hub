import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  selects: [] as unknown[][],
  updates: [] as Record<string, unknown>[],
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, fn: (tx: unknown) => unknown) =>
    fn({
      select: () => ({ from: () => ({ where: async () => h.selects.shift() ?? [] }) }),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => void h.updates.push(values),
        }),
      }),
    }),
}));
vi.mock('$server/services/inbox/daily-feed.service', () => ({
  resolveOrgTimezone: async () => 'UTC',
  orgLocalDateString: () => '2026-10-10',
}));

import { crmBirthdayRule } from './crm-birthday';

const ctx = { db: {} as never, tenantId: 'org-a' };
const VIEW_CLIENTS = { scope: 'role', capability: 'crm:view' };
const NOW = new Date('2026-10-10T12:00:00Z');
const clients = [
  { id: 'p1', name: 'Synthetic Client', dob: '1990-10-10' },
  { id: 'p2', name: 'Other Client', dob: '1985-10-10' },
  { id: 'p3', name: 'Yesterday Client', dob: '1970-10-09' },
];
const NAMES = /Synthetic Client|Other Client|Yesterday Client/;

beforeEach(() => {
  h.selects = [];
  h.updates = [];
});

describe('crm.birthday recipients', () => {
  it('addresses the notice to roles that may view clients, not to the whole organization', async () => {
    h.selects = [clients, [], []];
    const { upserts } = await crmBirthdayRule.evaluate(ctx, NOW);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({ ...VIEW_CLIENTS, orgId: 'org-a', kind: 'crm.birthday' });
  });

  // The client view right can be limited to a member's own clients, and such a member receives
  // this notice too: it says how many, and the client list it links to filters per reader.
  it('holds a count and no client name, so a member limited to their own clients learns no other name', async () => {
    h.selects = [clients, [], []];
    const { upserts } = await crmBirthdayRule.evaluate(ctx, NOW);
    expect(JSON.stringify(upserts)).not.toMatch(NAMES);
    expect(upserts[0]).toMatchObject({
      body: '2 clientes cumplen años hoy',
      data: { count: 2 },
      href: '/crm/customers',
    });
  });

  it('says one client in the singular', async () => {
    h.selects = [[clients[0]], [], []];
    const { upserts } = await crmBirthdayRule.evaluate(ctx, NOW);
    expect(upserts[0].body).toBe('1 cliente cumple años hoy');
  });

  it('rewrites notices written earlier with names: same recipients, count in place of the names', async () => {
    h.selects = [
      clients,
      [
        { id: 'n-today', subjectId: '2026-10-10' },
        { id: 'n-yesterday', subjectId: '2026-10-09' },
        { id: 'n-empty-day', subjectId: '2026-10-08' },
      ],
      [],
    ];
    await crmBirthdayRule.evaluate(ctx, NOW);
    expect(h.updates).toEqual([
      { ...VIEW_CLIENTS, body: '2 clientes cumplen años hoy', data: { count: 2 } },
      { ...VIEW_CLIENTS, body: '1 cliente cumple años hoy', data: { count: 1 } },
      { ...VIEW_CLIENTS, body: null, data: { count: 0 } },
    ]);
    expect(JSON.stringify(h.updates)).not.toMatch(NAMES);
  });

  it('writes nothing when no earlier notice is left to rewrite', async () => {
    h.selects = [[], [], []];
    await crmBirthdayRule.evaluate(ctx, NOW);
    expect(h.updates).toEqual([]);
  });
});
