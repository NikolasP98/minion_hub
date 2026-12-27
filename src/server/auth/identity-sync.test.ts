import { describe, it, expect } from 'vitest';
import { syncGoogleLogin } from './identity-sync.js';

describe('syncGoogleLogin', () => {
  it('creates identity metadata without changing an existing Workspace grant or its owner', async () => {
    const existing = {
      user_id: 'u1',
      scope: 'calendar',
      secret_ciphertext: 'sealed grant',
      secret_iv: 'existing iv',
    };
    const calls: { table: string; row: unknown; options: unknown }[] = [];
    const admin = {
      from: (table: string) => ({
        upsert: async (row: unknown, options: unknown) => {
          calls.push({ table, row, options });
          return { error: null };
        },
      }),
    };
    await syncGoogleLogin(admin, {
      id: 'u1',
      email: 'fixture@example.test',
      user_metadata: { full_name: 'Fixture' },
    });
    expect(calls[0]).toMatchObject({ table: 'profiles', row: { id: 'u1' } });
    expect(calls[1]).toMatchObject({
      table: 'user_identities',
      row: { user_id: 'u1', external_id: 'fixture@example.test', provider: 'google' },
      options: { onConflict: 'provider,external_id', ignoreDuplicates: true },
    });
    for (const field of Object.keys(existing).filter((key) => key !== 'user_id')) {
      expect(calls[1].row).not.toHaveProperty(field);
    }
  });
});
