import { describe, expect, it } from 'vitest';
import { syncGoogleLogin } from './identity-sync.js';

type Row = Record<string, unknown>;

/** Upserts like PostgREST: a conflict merges, or is skipped with ignoreDuplicates. */
function fakeAdmin(identities: Row[] = []) {
  const profiles: Row[] = [];
  return {
    profiles,
    identities,
    from: (table: string) => ({
      upsert: async (value: unknown, opts?: unknown) => {
        const row = value as Row;
        const rows = table === 'profiles' ? profiles : identities;
        const keys = (opts as { onConflict: string }).onConflict.split(',');
        const found = rows.find((r) => keys.every((k) => r[k] === row[k]));
        if (!found) rows.push(row);
        else if (!(opts as { ignoreDuplicates?: boolean }).ignoreDuplicates)
          Object.assign(found, row);
        return { error: null };
      },
    }),
  };
}

const user = { id: 'u1', email: 'fixture@example.test', user_metadata: { full_name: 'Fixture' } };

describe('syncGoogleLogin', () => {
  it('leaves an existing row with a stored credential unchanged', async () => {
    const existing = {
      user_id: 'u1',
      provider: 'google',
      external_id: 'fixture@example.test',
      scope: 'stored scope',
      secret_ciphertext: 'sealed',
      secret_iv: 'iv',
      updated_at: 'before',
    };
    const admin = fakeAdmin([{ ...existing }]);
    await syncGoogleLogin(admin, user);
    expect(admin.identities).toEqual([existing]);
    expect(admin.profiles[0]).toMatchObject({ id: 'u1', display_name: 'Fixture' });
  });

  it('gives a new user a Google row with no credential or scope', async () => {
    const admin = fakeAdmin();
    await syncGoogleLogin(admin, user);
    expect(admin.identities).toHaveLength(1);
    expect(admin.identities[0]).toMatchObject({
      user_id: 'u1',
      provider: 'google',
      kind: 'oauth',
      external_id: 'fixture@example.test',
    });
    for (const field of ['scope', 'secret_ciphertext', 'secret_iv'])
      expect(admin.identities[0]).not.toHaveProperty(field);
  });
});
