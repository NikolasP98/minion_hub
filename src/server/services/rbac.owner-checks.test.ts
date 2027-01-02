import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OperatorAuthorityRows } from '$server/auth/active-operator-principal';
import type { CoreCtx } from '$server/auth/core-ctx';
import { runWithEffectiveAuthority } from '$server/auth/effective-authority';
import {
  buildCapabilities,
  composeFreshCapabilitiesFromAuthorityRows,
  countsAsOwner,
  type CapabilityOverrideRow,
} from './rbac.service';

const ORG = '11111111-1111-4111-8111-111111111111';
const PROFILE = '22222222-2222-4222-8222-222222222222';

const stored = vi.hoisted(() => ({ rows: {} as unknown, writes: 0, tx: null as unknown }));
// Only the database is replaced: the rows go through the real role composer.
vi.mock('$server/auth/active-operator-principal', async (original) => ({
  ...(await original<typeof import('$server/auth/active-operator-principal')>()),
  readOperatorAuthorityReadOnlyInTx: async () => stored.rows,
  readOperatorAuthorityForWriteInTx: async () => stored.rows,
}));
vi.mock('$server/db/pg-client', () => ({
  getOrgTransactionDb: () => ({ transaction: (fn: (tx: unknown) => unknown) => fn(stored.tx) }),
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_ctx: unknown, fn: (tx: unknown) => unknown) => fn(stored.tx),
  withOrgCoreTransaction: (_ctx: unknown, tx: unknown, fn: (tx: unknown) => unknown) => fn(tx),
}));

const { setModuleEnabled } = await import('./modules.service');
const { isOrgOwner, setLockPolicy } = await import('./record-locks.service');
const { requireCostOwner } = await import('./stock-cost-restatement-draft.service');
const ctx = { db: {}, tenantId: ORG, profileId: PROFILE } as unknown as CoreCtx;

beforeEach(() => {
  /** Every read finds nothing; every insert counts as one write. */
  const chain = (rows: unknown[]): unknown =>
    new Proxy(() => {}, {
      get(_target, step: string) {
        if (step === 'then') return (ok: (value: unknown) => unknown) => Promise.resolve(ok(rows));
        return () => {
          if (step === 'insert') stored.writes += 1;
          return chain(step === 'returning' ? [{ id: 'event' }] : rows);
        };
      },
    });
  const start = (step: string) => () => {
    if (step === 'insert') stored.writes += 1;
    return chain([]);
  };
  stored.tx = { select: start('select'), insert: start('insert'), execute: async () => [] };
});

const localRules: CapabilityOverrideRow[] = ['settings', 'stock', 'finance'].map((module) => ({
  role_key: 'custom-administrator',
  module,
  can_view: true,
  can_create: true,
  can_edit: true,
  can_delete: true,
  can_export: true,
  can_manage: true,
  field_level: 1,
}));
function person(
  roleModel: 'legacy' | 'organization',
  membershipRole: string,
  assignedRoleKeys: string[],
) {
  const local = roleModel === 'organization';
  stored.rows = {
    version: 1,
    orgId: ORG,
    profileId: PROFILE,
    organizationStatus: 'active',
    deletionPending: false,
    roleModel,
    defaultRoleKey: local ? 'custom-administrator' : null,
    membershipRole,
    assignedRoleKeys,
    localRoleKeys: local ? ['custom-administrator', 'custom-front-desk'] : [],
    rules: local ? localRules : [],
    authorityRows: [],
  } satisfies OperatorAuthorityRows;
}

/** Runs the real checks. `refusal` proves a "no" is a refusal and not some other failure. */
async function access() {
  const attempt = async (work: () => unknown, refusal: Record<string, unknown>) => {
    stored.writes = 0;
    try {
      await work();
      return true;
    } catch (cause) {
      expect(cause).toMatchObject(refusal);
      expect(stored.writes).toBe(0);
      return false;
    }
  };
  return {
    lockHint: await isOrgOwner(ctx),
    lockWrite: await attempt(
      () =>
        setLockPolicy(
          ctx,
          { month: true, days: 60, webhook: false },
          { kind: 'person', id: PROFILE, name: 'Ada' },
        ),
      { code: 'owner_required' },
    ),
    cost: await attempt(
      async () =>
        requireCostOwner(
          await composeFreshCapabilitiesFromAuthorityRows(
            stored.rows as OperatorAuthorityRows,
            ORG,
            PROFILE,
          ),
        ),
      { code: 'forbidden' },
    ),
    modules: await attempt(
      () => setModuleEnabled(ctx, 'projects', true, { requireOrganizationAdministrator: true }),
      { status: 403 },
    ),
  };
}
const owner = { lockHint: true, lockWrite: true, cost: true, modules: true };
const administrator = { lockHint: false, lockWrite: false, cost: false, modules: true };
const nobody = { lockHint: false, lockWrite: false, cost: false, modules: false };

describe('owner and administrator checks follow the Team roles', () => {
  it.each<[string, 'legacy' | 'organization', string, string[], typeof owner]>([
    ['promoted to owner', 'legacy', 'member', ['owner'], owner],
    ['promoted to administrator', 'legacy', 'member', ['admin'], administrator],
    ['owner', 'legacy', 'owner', ['owner'], owner],
    ['owner with no Team role row', 'legacy', 'owner', [], owner],
    ['owner with a second role', 'legacy', 'member', ['staff', 'owner'], owner],
    ['former owner, now administrator', 'legacy', 'owner', ['admin'], administrator],
    ['former owner, now staff', 'legacy', 'owner', ['staff'], nobody],
    ['former administrator, now manager', 'legacy', 'admin', ['manager'], nobody],
    ['member', 'legacy', 'member', [], nobody],
    // Team has no owner role here, so these answers stay on the membership.
    ['owner', 'organization', 'owner', ['custom-administrator'], owner],
    ['administrator', 'organization', 'member', ['custom-administrator'], nobody],
    ['joined as administrator', 'organization', 'admin', ['custom-administrator'], administrator],
    ['old system role that no longer counts', 'organization', 'member', ['owner'], nobody],
  ])('%s (%s roles)', async (_case, model, membership, assigned, expected) => {
    person(model, membership, assigned);
    expect(await access()).toEqual(expected);
  });

  const preview = (roleKey: string) =>
    runWithEffectiveAuthority(
      {
        orgId: ORG,
        profileId: PROFILE,
        roleKey,
        generation: 'preview',
        rank: 0,
        invalid: false,
        capabilities: buildCapabilities([roleKey], []),
      },
      access,
    );
  it('a role preview gives no more than the person really has', async () => {
    person('legacy', 'member', ['manager']);
    expect(await preview('owner')).toEqual(nobody);
    person('legacy', 'member', ['admin']);
    expect(await preview('owner')).toEqual(administrator);
  });
  it('a role preview shows an owner what the previewed role may do', async () => {
    person('legacy', 'member', ['owner']);
    expect(await preview('admin')).toEqual(administrator);
    expect(await preview('staff')).toEqual(nobody);
  });
});

describe('countsAsOwner', () => {
  it.each<[string[], string, 'legacy' | 'organization', boolean]>([
    [['owner'], 'member', 'legacy', true],
    [[], 'owner', 'legacy', true],
    [['staff'], 'owner', 'legacy', false],
    [[], 'admin', 'legacy', false],
    [['custom-administrator'], 'owner', 'organization', true],
    [['owner'], 'member', 'organization', false],
  ])('roles %j, membership %s, %s model: %s', (assigned, membership, model, expected) => {
    expect(countsAsOwner(assigned, membership, model)).toBe(expected);
  });
});
