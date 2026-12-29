import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [] as Array<{ disabled: boolean }>,
  limit: vi.fn(),
  where: vi.fn(),
  target: vi.fn(),
}));
const tx = {
  select: () => ({ from: () => ({ where: h.where }) }),
};
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_s: unknown, fn: (t: typeof tx) => unknown) => fn(tx),
}));

vi.mock('./gateway-lease.service', () => ({ resolveOrgChannelTarget: h.target }));

import { PgDialect } from 'drizzle-orm/pg-core';
import { runWithBuildChannel } from '$server/gateway-channel';
import { runWithEffectiveAuthority } from '$server/auth/effective-authority';
import { buildCapabilities } from '$server/services/rbac.service';
import {
  isPluginDisabledForOrg,
  listOffPluginIds,
  resolveOrgPluginState,
} from './plugin-org.service';

const ctx = { db: {} as never, tenantId: 'org-1' };

beforeEach(() => {
  h.limit.mockReset().mockImplementation(async () => h.rows);
  h.where.mockReset().mockReturnValue({ limit: h.limit });
  h.target.mockReset();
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

describe('org plugin state (spec 208 D1)', () => {
  it('reads true switch rows for exactly the requested org and gateway', async () => {
    h.where.mockResolvedValue([{ pluginId: 'whatsapp' }]);
    expect(await listOffPluginIds(ctx, 'gw-1')).toEqual(['whatsapp']);
    const query = new PgDialect().sqlToQuery(h.where.mock.calls[0][0]);
    expect(query.sql).toBe(
      '("plugin_org_disabled"."org_id" = $1 and "plugin_org_disabled"."gateway_id" = $2 and "plugin_org_disabled"."disabled" = $3)',
    );
    expect(query.params).toEqual(['org-1', 'gw-1', true]);
  });

  it('uses the request build channel and the selected gateway', async () => {
    const target = { gatewayId: 'gw-dev', channel: 'dev' };
    h.target.mockResolvedValue(target);
    h.where.mockResolvedValue([{ pluginId: 'meta-graph' }]);
    await expect(runWithBuildChannel('dev', () => resolveOrgPluginState(ctx))).resolves.toEqual({
      target,
      off: ['meta-graph'],
    });
    expect(h.target).toHaveBeenCalledExactlyOnceWith('org-1', 'dev');
    expect(new PgDialect().sqlToQuery(h.where.mock.calls[0][0]).params).toEqual([
      'org-1',
      'gw-dev',
      true,
    ]);
  });

  it('returns a known empty list without a target and honors an explicit channel', async () => {
    h.target.mockResolvedValue(null);
    await expect(
      runWithBuildChannel('dev', () => resolveOrgPluginState(ctx, { buildChannel: 'prd' })),
    ).resolves.toEqual({ target: null, off: [] });
    expect(h.target).toHaveBeenCalledExactlyOnceWith('org-1', 'prd');
    expect(h.where).not.toHaveBeenCalled();
  });

  it('propagates a switch read failure', async () => {
    h.target.mockResolvedValue({ gatewayId: 'gw-prd', channel: 'prd' });
    h.where.mockRejectedValue(new Error('switch store unavailable'));
    await expect(resolveOrgPluginState(ctx)).rejects.toThrow('switch store unavailable');
  });

  it('reads the real org switch under simulated authority without delegating to a gateway', async () => {
    h.target.mockResolvedValue({ gatewayId: 'gw-dev', channel: 'dev' });
    h.where.mockImplementationOnce(async () => [{ pluginId: 'whatsapp' }]);
    await expect(
      runWithEffectiveAuthority(
        {
          profileId: 'synthetic-profile',
          orgId: ctx.tenantId,
          roleKey: 'staff',
          generation: 'fixture',
          rank: 1,
          invalid: false,
          capabilities: buildCapabilities([], []),
        },
        () => runWithBuildChannel('dev', () => resolveOrgPluginState(ctx)),
      ),
    ).resolves.toEqual({
      target: { gatewayId: 'gw-dev', channel: 'dev' },
      off: ['whatsapp'],
    });
    expect(h.target).toHaveBeenCalledWith(ctx.tenantId, 'dev');
  });
});
