import { describe, expect, it } from 'vitest';
import { planStaffEnrollment } from './bp-cutover-roster';

describe('clinic staff enrollment preflight', () => {
  const row = (sourceKey: string, email: string, roleKey = 'clinic-reception') => ({
    sourceKey,
    email,
    roleKey,
    emailVerified: true,
  });
  const identity = (email: string, profileId: string, organizationMember: boolean) => ({
    email,
    profileId,
    organizationMember,
    emailConfirmed: true,
  });

  it('protects both keys for the excluded account and preserves existing membership grants', () => {
    expect(
      planStaffEnrollment({
        source: ['source-owner', 'owner-alias', 'existing', 'ineligible'].map((sourceKey) => ({
          sourceKey,
          enabled: sourceKey !== 'ineligible',
        })),
        roster: [
          row('owner-alias', 'owner@example.test'),
          row('existing', ' member@EXAMPLE.test '),
          row('ineligible', 'ineligible@example.test'),
        ],
        identities: [
          identity('owner@example.test', 'protected', true),
          identity('member@example.test', 'member', true),
        ],
        protectedSourceKey: 'source-owner',
        protectedProfileId: 'protected',
        approvedRoleKeys: new Set(['clinic-reception']),
      }).map((r) => r.disposition),
    ).toEqual(['protected', 'protected', 'preserveMembership', 'disabled']);
  });

  it('allows only verified recipients and separates secure account setup from admission of an existing identity', () => {
    expect(
      planStaffEnrollment({
        source: ['missing', 'new', 'confirmed', 'broad', 'collision', 'duplicate'].map(
          (sourceKey) => ({ sourceKey, enabled: true }),
        ),
        roster: [
          row('new', 'new@example.test'),
          row('confirmed', 'confirmed@example.test'),
          row('broad', 'broad@example.test', 'owner'),
          row('collision', 'shared@example.test'),
          row('duplicate', 'shared@example.test'),
        ],
        identities: [identity('confirmed@example.test', 'existing', false)],
        protectedSourceKey: 'source-owner',
        protectedProfileId: 'protected',
        approvedRoleKeys: new Set(['clinic-reception', 'owner']),
      }).map((r) => r.disposition),
    ).toEqual([
      'needsVerifiedRoster',
      'secureAccountSetup',
      'approveVerifiedJoinRequest',
      'roleNotApproved',
      'identityConflict',
      'identityConflict',
    ]);
  });
});
