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

beforeEach(() => {
  h.selects = [];
  h.updates = [];
});

describe('crm.birthday recipients', () => {
  it('addresses the notice to roles that may view clients, not to the whole organization', async () => {
    h.selects = [[{ id: 'p1', name: 'Synthetic Client', dob: '1990-10-10' }], []];
    const { upserts } = await crmBirthdayRule.evaluate(ctx, new Date('2026-10-10T12:00:00Z'));
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({ ...VIEW_CLIENTS, orgId: 'org-a', kind: 'crm.birthday' });
  });

  it('narrows notices already written for the whole organization on the next run', async () => {
    h.selects = [[], []];
    await crmBirthdayRule.evaluate(ctx, new Date('2026-10-10T12:00:00Z'));
    expect(h.updates).toEqual([VIEW_CLIENTS]);
  });
});
