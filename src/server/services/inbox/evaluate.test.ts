import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCoreDb: vi.fn(),
  insertNotifications: vi.fn(),
  resolveByKeys: vi.fn(),
  listModuleStates: vi.fn(),
  rule: vi.fn(),
}));

vi.mock('$server/db/pg-client', () => ({ getCoreDb: mocks.getCoreDb }));
vi.mock('$server/services/modules.service', () => ({
  listModuleStates: mocks.listModuleStates,
}));
vi.mock('$server/services/inbox/inbox.service', () => ({
  insertNotifications: mocks.insertNotifications,
  resolveByKeys: mocks.resolveByKeys,
}));
vi.mock('$server/services/inbox/rules', () => ({
  INBOX_RULES: [{ key: 'test.rule', toggleId: 'stock', evaluate: mocks.rule }],
}));

import { evaluateInboxRules } from './evaluate';

const ORG_A = 'org-a';
const ORG_B = 'org-b';

function dbWithOrgRows(orgIds: string[]) {
  return { execute: vi.fn().mockResolvedValue(orgIds.map((org_id) => ({ org_id }))) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.insertNotifications.mockImplementation(async (_ctx, drafts: unknown[]) => drafts.length);
  mocks.resolveByKeys.mockResolvedValue(0);
  mocks.listModuleStates.mockResolvedValue({});
});

describe('evaluateInboxRules — per-org isolation', () => {
  it('skips the stock rule when Stock is off and runs it for an org with no switch row', async () => {
    mocks.getCoreDb.mockReturnValue(dbWithOrgRows([ORG_A, ORG_B]));
    mocks.listModuleStates.mockImplementation(async ({ tenantId }: { tenantId: string }) =>
      tenantId === ORG_A ? { stock: false } : {},
    );
    mocks.rule.mockResolvedValue({ upserts: [], resolve: ['stale-key'] });
    const now = new Date('2026-10-10T12:00:00Z');

    await evaluateInboxRules(now);

    expect(mocks.rule).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: ORG_B }),
      now,
    );
    expect(mocks.listModuleStates.mock.calls.map(([ctx]) => ctx.tenantId)).toEqual([ORG_A, ORG_B]);
    expect(mocks.resolveByKeys).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: ORG_B }),
      ['stale-key'],
    );
  });

  it('one org throwing does not stop the next org from running', async () => {
    mocks.getCoreDb.mockReturnValue(dbWithOrgRows([ORG_A, ORG_B]));
    mocks.rule.mockImplementation(async (ctx: { tenantId: string }) => {
      if (ctx.tenantId === ORG_A) throw new Error('boom');
      return { upserts: [{ dedupeKey: 'k', scope: 'org', kind: 'test', title: 't' }], resolve: [] };
    });

    const results = await evaluateInboxRules(new Date('2026-10-10T12:00:00Z'));

    expect(results).toHaveLength(2);
    const a = results.find((r) => r.orgId === ORG_A)!;
    const b = results.find((r) => r.orgId === ORG_B)!;
    // Org A's rule threw, but evaluateOrg swallows a per-rule failure and still
    // reports ok (the isolation boundary is the rule, caught inside the loop).
    expect(a.ok).toBe(true);
    expect(a.upserted).toBe(0);
    expect(b.ok).toBe(true);
    expect(b.upserted).toBe(1);
    expect(mocks.insertNotifications).toHaveBeenCalledTimes(1);
  });

  it('stops evaluation when the switch read fails and continues with the next org', async () => {
    mocks.getCoreDb.mockReturnValue(dbWithOrgRows([ORG_A, ORG_B]));
    mocks.listModuleStates.mockRejectedValueOnce(new Error('switch read failed'));
    mocks.rule.mockResolvedValue({ upserts: [], resolve: [] });
    const now = new Date('2026-10-10T12:00:00Z');

    expect(await evaluateInboxRules(now)).toMatchObject([
      { orgId: ORG_A, ok: false, upserted: 0, resolved: 0, error: 'switch read failed' },
      { orgId: ORG_B, ok: true },
    ]);
    expect(mocks.rule).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: ORG_B }),
      now,
    );
    expect(mocks.insertNotifications).not.toHaveBeenCalled();
    expect(mocks.resolveByKeys).not.toHaveBeenCalled();
  });

  it('resolves dedupe keys the rule reports as cleared', async () => {
    mocks.getCoreDb.mockReturnValue(dbWithOrgRows([ORG_A]));
    mocks.rule.mockResolvedValue({ upserts: [], resolve: ['stale-key'] });
    mocks.resolveByKeys.mockResolvedValue(1);

    const [result] = await evaluateInboxRules(new Date());

    expect(mocks.resolveByKeys).toHaveBeenCalledWith(expect.objectContaining({ tenantId: ORG_A }), [
      'stale-key',
    ]);
    expect(result.resolved).toBe(1);
  });

  it('writes all of a rule’s drafts in one batch call, and counts only inserted rows', async () => {
    mocks.getCoreDb.mockReturnValue(dbWithOrgRows([ORG_A]));
    const drafts = ['k1', 'k2', 'k3'].map((dedupeKey) => ({
      dedupeKey,
      scope: 'org',
      kind: 'test',
      title: 't',
    }));
    mocks.rule.mockResolvedValue({ upserts: drafts, resolve: [] });
    // Two of the three keys already exist: the batch inserts one row.
    mocks.insertNotifications.mockResolvedValue(1);

    const [result] = await evaluateInboxRules(new Date());

    expect(mocks.insertNotifications).toHaveBeenCalledTimes(1);
    expect(mocks.insertNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: ORG_A }),
      drafts,
    );
    expect(result.upserted).toBe(1);
  });

  it('makes no write when a rule has no drafts', async () => {
    mocks.getCoreDb.mockReturnValue(dbWithOrgRows([ORG_A]));
    mocks.rule.mockResolvedValue({ upserts: [], resolve: [] });

    await evaluateInboxRules(new Date());

    expect(mocks.insertNotifications).not.toHaveBeenCalled();
  });
});
