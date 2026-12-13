import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as Array<{ disabled: boolean }>, limit: vi.fn() }));
const tx = {
  select: () => ({ from: () => ({ where: () => ({ limit: h.limit }) }) }),
};
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_s: unknown, fn: (t: typeof tx) => unknown) => fn(tx),
}));

import { isPluginDisabledForOrg } from './plugin-org.service';

const ctx = { db: {} as never, tenantId: 'org-1' };

beforeEach(() => {
  h.limit.mockReset().mockImplementation(async () => h.rows);
});

describe('isPluginDisabledForOrg (spec 168 FR-01)', () => {
  it('an absent row means enabled', async () => {
    h.rows = [];
    expect(await isPluginDisabledForOrg(ctx, 'gw-1', 'whatsapp')).toBe(false);
  });

  it('a row with disabled = true means off', async () => {
    h.rows = [{ disabled: true }];
    expect(await isPluginDisabledForOrg(ctx, 'gw-1', 'whatsapp')).toBe(true);
  });

  it('a row with disabled = false means enabled', async () => {
    h.rows = [{ disabled: false }];
    expect(await isPluginDisabledForOrg(ctx, 'gw-1', 'whatsapp')).toBe(false);
  });

  it('reads one row', async () => {
    h.rows = [];
    await isPluginDisabledForOrg(ctx, 'gw-1', 'whatsapp');
    expect(h.limit).toHaveBeenCalledWith(1);
  });
});
