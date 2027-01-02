import { describe, expect, it, vi } from 'vitest';
import type { OperatorAuthorityRows } from '$server/auth/active-operator-principal';
import type { CoreCtx } from '$server/auth/core-ctx';
import { runWithEffectiveAuthority } from '$server/auth/effective-authority';
import { buildCapabilities, type CapabilityOverrideRow } from '../rbac.service';

const ORG = '11111111-1111-4111-8111-111111111111';
const PROFILE = '22222222-2222-4222-8222-222222222222';

const stored = vi.hoisted(() => ({
  rows: {} as unknown,
  writes: 0,
  db: {} as Record<string, unknown>,
}));
// Only the database is replaced: the rows go through the real role composer.
vi.mock('$server/auth/active-operator-principal', () => ({
  readOperatorAuthorityReadOnlyInTx: async () => stored.rows,
  readOperatorAuthorityForWriteInTx: async () => stored.rows,
}));
vi.mock('$server/db/pg-client', () => ({ getOrgTransactionDb: () => stored.db }));
vi.mock('$server/db/with-org-core', () => {
  const chain: Record<string, unknown> = Object.assign(stored.db, {
    execute: async () => [],
    transaction: (fn: (tx: unknown) => unknown) => fn(chain),
    where: () => Object.assign(Promise.resolve([]), chain),
    returning: async () => {
      stored.writes += 1;
      return [{ orgId: ORG, currency: 'PEN', serviceCorrectionWindowHours: 48 }];
    },
  });
  for (const step of ['select', 'from', 'insert', 'values', 'update', 'set'])
    chain[step] = () => chain;
  return {
    withOrgCore: (_ctx: unknown, fn: (tx: unknown) => unknown) => fn(chain),
    withOrgCoreTransaction: (_ctx: unknown, tx: unknown, fn: (tx: unknown) => unknown) => fn(tx),
  };
});
vi.mock('./lock-key', () => ({
  lockPosSettingsShared: vi.fn(),
  lockPosSettingsExclusive: vi.fn(),
}));

const { canEditBookingServiceCorrectionWindow, setPosBookingServiceCorrectionWindow } =
  await import('./settings');
const ctx = { db: {}, tenantId: ORG, profileId: PROFILE } as unknown as CoreCtx;

/** A role of the organization model has only what its rules grant. */
const rule = (role_key: string, module: string, can_manage: boolean): CapabilityOverrideRow => ({
  role_key,
  module,
  can_view: true,
  can_create: true,
  can_edit: true,
  can_delete: true,
  can_export: true,
  can_manage,
});
const localRules = [
  rule('custom-administrator', 'settings', true),
  rule('custom-administrator', 'pos', true),
  rule('custom-front-desk', 'pos', true),
];
const person = (
  roleModel: 'legacy' | 'organization',
  membershipRole: string,
  assignedRoleKeys: string[],
  legacyRules: CapabilityOverrideRow[] = [],
) => {
  const local = roleModel === 'organization';
  stored.rows = {
    version: 1,
    orgId: ORG,
    profileId: PROFILE,
    organizationStatus: 'active',
    deletionPending: false,
    roleModel,
    defaultRoleKey: local ? 'custom-front-desk' : null,
    membershipRole,
    assignedRoleKeys,
    localRoleKeys: local ? ['custom-administrator', 'custom-front-desk'] : [],
    rules: local ? localRules : legacyRules,
    authorityRows: [],
  } satisfies OperatorAuthorityRows;
};

/** What the screen offers and what saving does: they must always agree. */
async function access() {
  stored.writes = 0;
  const offered = await canEditBookingServiceCorrectionWindow(ctx);
  const saved = await setPosBookingServiceCorrectionWindow(ctx, 48).then(
    () => true,
    (e: { code?: string }) => {
      expect(e.code).toBe('forbidden');
      return false;
    },
  );
  expect(stored.writes).toBe(saved ? 1 : 0);
  return { offered, saved };
}
const yes = { offered: true, saved: true };
const no = { offered: false, saved: false };

describe('service correction window follows the Team roles', () => {
  it.each<[string, 'legacy' | 'organization', string, string[], typeof yes]>([
    ['promoted to administrator', 'legacy', 'member', ['admin'], yes],
    ['promoted to owner', 'legacy', 'member', ['owner'], yes],
    ['administrator role replaced by manager', 'legacy', 'admin', ['manager'], no],
    ['owner role replaced by staff', 'legacy', 'owner', ['staff'], no],
    ['owner', 'legacy', 'owner', ['owner'], yes],
    ['owner from before Team roles', 'legacy', 'owner', [], yes],
    ['manager', 'legacy', 'member', ['manager'], no],
    ['manager and administrator', 'legacy', 'member', ['manager', 'admin'], yes],
    ['promoted to administrator', 'organization', 'member', ['custom-administrator'], yes],
    ['administrator role replaced', 'organization', 'admin', ['custom-front-desk'], no],
    ['administrator role removed', 'organization', 'admin', [], no],
    ['owner', 'organization', 'owner', ['custom-administrator'], yes],
    ['old system role that no longer counts', 'organization', 'member', ['admin'], no],
  ])('%s (%s roles)', async (_case, model, membership, assigned, expected) => {
    person(model, membership, assigned);
    expect(await access()).toEqual(expected);
  });

  it('the Settings: manage permission decides, not the role name', async () => {
    person('legacy', 'member', ['manager'], [rule('manager', 'settings', true)]);
    expect(await access()).toEqual(yes);
    person('legacy', 'admin', ['admin'], [rule('admin', 'settings', false)]);
    expect(await access()).toEqual(no);
  });

  const preview = (roleKey: string, rules: CapabilityOverrideRow[]) =>
    runWithEffectiveAuthority(
      {
        orgId: ORG,
        profileId: PROFILE,
        roleKey,
        generation: 'preview',
        rank: 0,
        invalid: false,
        capabilities: buildCapabilities([roleKey], rules),
      },
      access,
    );

  it('a role preview does not widen access', async () => {
    person('legacy', 'member', ['manager']);
    expect(await preview('admin', [])).toEqual(no);
    person('organization', 'member', ['custom-front-desk']);
    expect(await preview('custom-administrator', localRules)).toEqual(no);
  });

  it('a role preview shows an administrator what the previewed role may do', async () => {
    person('legacy', 'owner', ['owner']);
    expect(await preview('manager', [])).toEqual(no);
    expect(await preview('admin', [])).toEqual(yes);
    person('organization', 'owner', ['custom-administrator']);
    expect(await preview('custom-front-desk', localRules)).toEqual(no);
  });
});
