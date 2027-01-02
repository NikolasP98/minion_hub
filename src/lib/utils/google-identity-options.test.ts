import { createClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { googleIdentityOptions } from './google-identity-options';

describe('Google identity authorize request', () => {
  it('sends only identity scopes with incremental grants disabled', async () => {
    const fetch = vi.fn();
    const auth = createClient('http://127.0.0.1:54321', 'fixture-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch },
    }).auth;
    const { data, error } = await auth.signInWithOAuth({
      provider: 'google',
      options: {
        ...googleIdentityOptions('http://127.0.0.1:5199/auth/callback'),
        skipBrowserRedirect: true,
      },
    });
    expect(error).toBeNull();
    const url = new URL(data.url ?? '');
    expect(url.searchParams.get('scopes')?.split(' ').sort()).toEqual([
      'email',
      'openid',
      'profile',
    ]);
    expect(url.searchParams.get('include_granted_scopes')).toBe('false');
    expect(url.searchParams.has('prompt')).toBe(false);
    expect(url.searchParams.has('access_type')).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

it('serializes only identity authorization through the installed Supabase SDK', async () => {
  const client = createClient('https://auth.fixture.test', 'synthetic', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async () => {
        throw new Error('No network is needed to create the OAuth URL');
      },
    },
  });
  const { data, error } = await client.auth.signInWithOAuth({
    provider: 'google',
    options: {
      ...googleIdentityOptions('https://app.fixture.test/auth/callback'),
      skipBrowserRedirect: true,
    },
  });
  expect(error).toBeNull();
  const url = new URL(data.url!);
  expect(url.origin).toBe('https://auth.fixture.test');
  expect(url.searchParams.get('provider')).toBe('google');
  expect(url.searchParams.get('scopes')).toBe('openid email profile');
  expect(url.searchParams.get('include_granted_scopes')).toBe('false');
  expect(url.searchParams.has('access_type')).toBe(false);
  expect(url.searchParams.has('prompt')).toBe(false);
});

it('sends the same identity-only scope through the authenticated SDK link entry point', async () => {
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'local-link-fixture',
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url');
  const accessToken = 'e30.' + payload + '.fixture';
  const endpoint = 'https://auth.fixture.test';
  const continuation = 'https://hub.fixture.test/auth/callback?next=%2Faccount';
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/auth/v1/user') return Response.json({ id: 'local-link-fixture' });
    if (url.pathname === '/auth/v1/user/identities/authorize')
      return Response.json({ url: 'https://issuer.fixture.test/authorize' });
    throw new Error('Unexpected synthetic auth request');
  });
  const auth = createClient(endpoint, 'fixture', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: stub },
  }).auth;
  const session = await auth.setSession({ access_token: accessToken, refresh_token: 'fixture' });
  expect(session.error).toBeNull();

  const result = await auth.linkIdentity({
    provider: 'google',
    options: { ...googleIdentityOptions(continuation), skipBrowserRedirect: true },
  });
  expect(result.error).toBeNull();
  expect(result.data.url).toBe('https://issuer.fixture.test/authorize');
  expect(stub).toHaveBeenCalledTimes(2);
  const [input, init] = stub.mock.calls[1] as unknown as [string, RequestInit];
  const url = new URL(input);
  expect(url.origin).toBe(endpoint);
  expect(url.pathname).toBe('/auth/v1/user/identities/authorize');
  expect(url.searchParams.get('provider')).toBe('google');
  expect(url.searchParams.get('scopes')).toBe('openid email profile');
  expect(url.searchParams.get('redirect_to')).toBe(continuation);
  expect(url.searchParams.get('include_granted_scopes')).toBe('false');
  expect(url.searchParams.has('access_type')).toBe(false);
  expect(url.searchParams.has('prompt')).toBe(false);
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + accessToken);
});

it('is the only way any Hub file starts Google OAuth', () => {
  const sources = import.meta.glob<string>(['/src/**/*.{svelte,ts}', '!/src/**/*.test.ts'], {
    query: '?raw',
    import: 'default',
    eager: true,
  });
  const launchers = Object.entries(sources).filter(([, code]) =>
    /\.(signInWithOAuth|linkIdentity)\(/.test(code),
  );
  expect(launchers.map(([file]) => file).sort()).toEqual([
    '/src/lib/components/users/ConnectedIdentities.svelte',
    '/src/routes/login/+page.svelte',
  ]);
  for (const [, code] of launchers) expect(code).toContain('options: googleIdentityOptions(');
  expect(
    Object.entries(sources)
      .filter(([, code]) => code.includes('googleapis.com/auth/'))
      .map(([file]) => file),
  ).toEqual([]);
});
