import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keys, tags } from '@minion-stack/cache';
import { effectiveModuleEnabled } from '$lib/modules/availability';
import { loadSystemAgentVMs } from '$lib/server/system-agents/registry';
import type { CoreCtx } from '$server/auth/core-ctx';
import { appModules } from '$server/db/pg-modules-schema';
import { orgApps } from '$server/db/pg-schema/org-apps';
import { bothEnabled, isModuleEnabled, listModuleStates } from './modules.service';
import { listOrgApps, setOrgApp } from './org-apps.service';

const f = vi.hoisted(() => ({
  cached: vi.fn((_key: unknown, _options: unknown, run: () => unknown) => run()),
  invalidate: vi.fn(async (_tags: readonly string[]) => {}),
  select: vi.fn(),
  insert: vi.fn(),
  values: vi.fn(),
  delete: vi.fn(),
  where: vi.fn(async () => []),
  onConflictDoNothing: vi.fn(async () => {}),
}));
vi.mock('@minion-stack/cache', async (original) => ({
  ...(await original<typeof import('@minion-stack/cache')>()),
  cached: f.cached,
  invalidateTags: f.invalidate,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, run: (tx: unknown) => unknown) =>
    run({ select: f.select, insert: f.insert, delete: f.delete }),
}));
vi.mock('$server/services/reminder-config.service', () => ({
  getReminderConfig: async () => null,
}));
vi.mock('$server/services/reminders.service', () => ({ getReminderActivity: async () => null }));
vi.mock('$lib/server/gateway-rpc', () => ({ gatewayCallAsUser: async () => null }));
vi.mock('$lib/server/artifacts/store', () => ({
  countArtifacts: async () => 0,
  listRecentArtifacts: async () => [],
}));

const ctx = { db: {} as CoreCtx['db'], tenantId: 'org-a' };
const appTags = [...tags.tenantDomain(ctx.tenantId, 'apps')];
const appsRows = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  appsRows.mockResolvedValue([{ app: 'clinic' }, { app: 'extras' }]);
  f.select.mockReturnValue({
    from: (table: unknown) => ({
      where:
        table === orgApps
          ? appsRows
          : async () => {
              expect(table).toBe(appModules);
              return [
                { moduleId: 'stock', enabled: false },
                { moduleId: 'scheduling', enabled: true },
              ];
            },
    }),
  });
  f.insert.mockReturnValue({ values: f.values });
  f.values.mockReturnValue({ onConflictDoNothing: f.onConflictDoNothing });
  f.delete.mockReturnValue({ where: f.where });
});

describe('org app service', () => {
  it('reads the scoped app keys in a cache separate from module and plan state', async () => {
    expect(await listOrgApps(ctx)).toEqual(['clinic', 'extras']);
    expect(appsRows).toHaveBeenCalledOnce();
    expect(f.cached).toHaveBeenCalledWith(
      keys.hub('org-apps', { t: ctx.tenantId }),
      { ttl: '5m', swr: '1m', tags: appTags },
      expect.any(Function),
    );
  });

  it.each(['empty', 'unreadable'])(
    'reports an %s result once and does not gate pages',
    async (mode) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        if (mode === 'empty') appsRows.mockResolvedValueOnce([]);
        else appsRows.mockRejectedValueOnce(Error('SQL error'));
        expect(await listOrgApps(ctx)).toBeUndefined();
        expect(warn.mock.calls).toEqual([[`[org-apps] ${mode}`, { orgId: ctx.tenantId }]]);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('invalidates the app snapshot after either successful write, but not after a failed write', async () => {
    await setOrgApp(ctx, 'clinic', true, 'profile-a');
    expect(f.insert).toHaveBeenCalledWith(orgApps);
    expect(f.values).toHaveBeenCalledWith({ orgId: 'org-a', app: 'clinic', addedBy: 'profile-a' });
    expect(f.onConflictDoNothing).toHaveBeenCalledBefore(f.invalidate);
    await setOrgApp(ctx, 'clinic', false);
    expect(f.delete).toHaveBeenCalledWith(orgApps);
    expect(f.invalidate.mock.calls).toEqual([[['t:org-a:apps']], [['t:org-a:apps']]]);

    f.onConflictDoNothing.mockRejectedValueOnce(Error('SQL error'));
    await expect(setOrgApp(ctx, 'clinic', true)).rejects.toThrow('SQL error');
    expect(f.invalidate).toHaveBeenCalledTimes(2);
  });

  it('does not alter module switches, effective checks or the assistant module list', async () => {
    const readers = async () => {
      const states = await listModuleStates(ctx);
      return {
        states,
        scheduling: await isModuleEnabled(ctx, 'scheduling'),
        stockAndPos: await bothEnabled(ctx, 'stock', 'pos'),
        effectiveScheduling: effectiveModuleEnabled('business', states, 'scheduling'),
        agents: (await loadSystemAgentVMs(ctx)).map((agent) => agent.id),
      };
    };
    const before = await readers();
    expect(before).toMatchObject({
      states: { stock: false, scheduling: true },
      scheduling: true,
      stockAndPos: false,
      effectiveScheduling: true,
    });
    expect(before.agents).toContain('scheduling.reminders');
    appsRows.mockResolvedValue([{ app: 'extras' }]);
    expect(await listOrgApps(ctx)).toEqual(['extras']);
    f.cached.mockClear();
    expect(await readers()).toEqual(before);
    expect(
      f.cached.mock.calls.every(([key]) => key === keys.hub('module-states', { t: ctx.tenantId })),
    ).toBe(true);
  });
});
