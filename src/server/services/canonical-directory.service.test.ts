import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.fn();
vi.mock('$server/db/pg-pool', () => ({ getPgClient: () => query }));

import {
  hasCanonicalMembership,
  loadCanonicalDirectory,
  loadCanonicalMemberships,
  loadCanonicalProfile,
} from './canonical-directory.service';

beforeEach(() => vi.clearAllMocks());

describe('canonical directory', () => {
  it('loads the complete profile used by the auth bridge', async () => {
    const profile = {
      id: '3ab72ffb-6cac-4933-b35e-cd12aa7ccbd6',
      email: 'nikolas.pinon98@gmail.com',
      display_name: 'Nikolas Sarria',
      role: 'admin',
      avatar_url: null,
      created_at: '2026-05-26T00:31:21.009Z',
      username: null,
    };
    query.mockResolvedValueOnce([profile]);

    await expect(loadCanonicalProfile(profile.id)).resolves.toEqual(profile);
  });

  it('retries only a missing enrichment column with the core profile', async () => {
    query
      .mockRejectedValueOnce(Object.assign(new Error('column missing'), { code: '42703' }))
      .mockResolvedValueOnce([
        {
          id: '3ab72ffb-6cac-4933-b35e-cd12aa7ccbd6',
          email: 'nikolas.pinon98@gmail.com',
          display_name: 'Nikolas Sarria',
          role: 'admin',
        },
      ]);

    await expect(
      loadCanonicalProfile('3ab72ffb-6cac-4933-b35e-cd12aa7ccbd6'),
    ).resolves.toMatchObject({
      role: 'admin',
      avatar_url: null,
      created_at: null,
      username: null,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('returns ordered canonical memberships without a PostgREST dependency', async () => {
    const memberships = [
      { id: 'org-a', name: 'Bernibites', slug: null, kind: 'business', role: 'owner' },
      { id: 'org-b', name: 'MINION', slug: 'minion', kind: 'business', role: 'owner' },
    ];
    query.mockResolvedValueOnce(memberships);

    await expect(loadCanonicalMemberships('profile-1')).resolves.toEqual(memberships);
  });

  describe('profile and organizations together', () => {
    const profile = {
      id: 'profile-1',
      email: 'member@example.test',
      display_name: 'Member',
      role: null,
      avatar_url: null,
      created_at: '2026-05-26T00:31:21.009Z',
      username: null,
      onboarded_at: null,
    };
    const org = (id: string | null) => ({
      org_id: id,
      org_name: id && `Name ${id}`,
      org_slug: null,
      org_kind: id && 'business',
      org_role: id && 'staff',
      org_onboarded_at: null,
      org_hub_name: null,
    });

    it('reads both in one statement and keeps the organization order', async () => {
      query.mockResolvedValueOnce([
        { ...profile, ...org('org-a') },
        { ...profile, ...org('org-b') },
      ]);
      const result = await loadCanonicalDirectory('profile-1');
      expect(result.profile).toEqual(profile);
      expect(result.memberships.map((m) => [m.id, m.name, m.role, m.hub_name])).toEqual([
        ['org-a', 'Name org-a', 'staff', null],
        ['org-b', 'Name org-b', 'staff', null],
      ]);
      expect(query).toHaveBeenCalledTimes(1);
    });

    it('keeps the profile of a member without an organization', async () => {
      query.mockResolvedValueOnce([{ ...profile, ...org(null) }]);
      await expect(loadCanonicalDirectory('profile-1')).resolves.toEqual({
        profile,
        memberships: [],
      });
    });

    it('falls back to the two separate reads while a column is missing', async () => {
      query
        .mockRejectedValueOnce(Object.assign(new Error('column missing'), { code: '42703' }))
        .mockResolvedValueOnce([profile])
        .mockResolvedValueOnce([{ id: 'org-a', name: 'Alpha' }]);
      await expect(loadCanonicalDirectory('profile-1')).resolves.toEqual({
        profile,
        memberships: [{ id: 'org-a', name: 'Alpha' }],
      });
    });

    it('reports a database failure instead of an unknown user', async () => {
      query.mockRejectedValueOnce(new Error('connection failed'));
      await expect(loadCanonicalDirectory('profile-1')).rejects.toThrow('connection failed');
    });
  });

  it('distinguishes no membership from a database error', async () => {
    query.mockResolvedValueOnce([]);
    await expect(hasCanonicalMembership('profile-1')).resolves.toBe(false);

    query.mockRejectedValueOnce(new Error('connection failed'));
    await expect(hasCanonicalMembership('profile-1')).rejects.toThrow('connection failed');
  });
});
