import { beforeEach, describe, expect, it, vi } from 'vitest';

const vault = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  write: vi.fn(),
}));

vi.mock('$server/supabase', () => ({
  supabaseServer: () => ({
    auth: {
      exchangeCodeForSession: async () => ({
        data: {
          session: { provider_refresh_token: 'unexpected-workspace-token' },
          user: {
            id: 'u1',
            email: 'login@example.test',
            identities: [{ provider: 'google', identity_data: { email: 'linked@example.test' } }],
          },
        },
        error: null,
      }),
    },
  }),
  supabaseAdmin: () => ({
    from: (table: string) => ({
      upsert: async (row: Record<string, unknown>, options: { ignoreDuplicates?: boolean }) => {
        vault.write(table, row, options);
        if (table === 'user_identities') {
          const key = `${row.provider}:${row.external_id}`;
          if (!options.ignoreDuplicates || !vault.rows.has(key)) vault.rows.set(key, row);
        }
        return { error: null };
      },
    }),
  }),
}));
import { GET } from './+server';

const land = async (search: string, cookie: string | undefined) => {
  const deleted: string[] = [];
  try {
    await GET({
      url: new URL(`https://hub.test/auth/callback${search}`),
      cookies: { get: () => cookie, delete: (n: string) => deleted.push(n) },
    } as never);
  } catch (r) {
    return { location: (r as { location: string }).location, deleted };
  }
  throw new Error('no redirect');
};

beforeEach(() => {
  vi.clearAllMocks();
  vault.rows.clear();
});

describe('GET /auth/callback return path', () => {
  it('leaves stored credentials alone and ignores provider refresh tokens', async () => {
    const old = {
      user_id: 'original-owner',
      scope: 'legacy-scope',
      secret_ciphertext: 'retained',
      secret_iv: 'fixture',
    };
    const calendar = { ...old, user_id: 'u1', scope: 'dedicated-calendar-fixture' };
    vault.rows.set('google:login@example.test', { ...old });
    vault.rows.set('google-calendar:u1', { ...calendar });
    await land('?code=fixture', undefined);
    expect(vault.write).toHaveBeenCalledWith(
      'user_identities',
      expect.objectContaining({
        user_id: 'u1',
        provider: 'google',
        external_id: 'login@example.test',
      }),
      expect.objectContaining({ ignoreDuplicates: true }),
    );
    expect(vault.rows.get('google:login@example.test')).toEqual(old);
    expect(vault.rows.get('google-calendar:u1')).toEqual(calendar);
    // The linked address differs from the login address: no second Google row may appear.
    expect(vault.rows.size).toBe(2);
    expect(JSON.stringify(vault.write.mock.calls)).not.toContain('unexpected-workspace-token');
  });

  it('returns to the page kept by the login page, and forgets it', async () => {
    const path = '/oauth/authorize?client_id=mcpc_a&state=s';
    const r = await land('?code=c', path);
    expect(r.location).toBe(path);
    expect(r.deleted).toEqual(['login_next']);
  });

  it('falls back to next, then /home; never leaves the origin', async () => {
    expect((await land('?code=c&next=/pos', undefined)).location).toBe('/pos');
    expect((await land('?code=c', undefined)).location).toBe('/home');
    for (const evil of [
      '//evil.test',
      'https://evil.test',
      '/\\evil.test',
      '/\t/evil.test',
      '/\n/evil.test',
      '//evil.test/%2F',
    ])
      expect((await land('?code=c', evil)).location).toBe('/home');
    // The same values arriving as the `next` parameter (already percent-decoded by the URL parser).
    for (const next of ['/%09/evil.test', '/%5Cevil.test', '//evil.test', '/%2F%2Fevil.test'])
      expect((await land(`?code=c&next=${next}`, undefined)).location).toBe('/home');
  });

  it('keeps a normal approval path with its full query string', async () => {
    const path =
      '/oauth/authorize?client_id=mcpc_a&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcb&state=a%2Fb';
    expect((await land('?code=c', path)).location).toBe(path);
    expect((await land(`?code=c&next=${encodeURIComponent(path)}`, undefined)).location).toBe(path);
  });
});
