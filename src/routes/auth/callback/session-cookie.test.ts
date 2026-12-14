import { afterEach, expect, it, vi } from 'vitest';
import { supabaseServer } from '$server/supabase';
import { GET } from './+server';

vi.mock('$env/dynamic/public', () => ({
  env: { PUBLIC_SUPABASE_URL: 'https://fixture.test', PUBLIC_SUPABASE_ANON_KEY: 'synthetic' },
}));
vi.mock('$env/dynamic/private', () => ({
  env: { SUPABASE_SERVICE_ROLE_KEY: 'synthetic-admin-fixture' },
}));

afterEach(() => vi.unstubAllGlobals());

const fixtureOrigin = 'https://fixture.test';
const sessionKey = 'sb-fixture-auth-token';
const upstreamAccess = 'fixture-upstream-access-marker';
const upstreamRefresh = 'fixture-upstream-refresh-marker';
const appAccess = 'fixture-app-access';
const appRefresh = 'fixture-app-refresh';
const email = 'fixture@example.test';
const previousGrant = {
  user_id: 'fixture-user',
  provider: 'google',
  external_id: email,
  secret_ciphertext: 'retained-fixture-grant',
  scope: 'retained-fixture-scope',
};

function providerIdentity(provider: string) {
  return { provider, identity_data: { email } };
}

function createCallbackFixture({
  identities = ['google'],
  providers = identities,
  primary = identities[0],
  includeMetadata = true,
  hasRefresh = true,
  linkExists = false,
  next = '/home?view=recent',
  continuation,
  exchangeError = false,
  exchangeMalformed = false,
  exchangeResponse,
  transformExchange,
}: {
  identities?: string[];
  providers?: string[];
  primary?: string;
  includeMetadata?: boolean;
  hasRefresh?: boolean;
  linkExists?: boolean;
  next?: string;
  continuation?: string;
  exchangeError?: boolean;
  exchangeMalformed?: boolean;
  exchangeResponse?: () => Response;
  transformExchange?: (body: Record<string, unknown>) => Record<string, unknown>;
} = {}) {
  const outgoing: { name: string; value: string; httpOnly?: boolean; maxAge?: number }[] = [];
  const browserJar = new Map([[sessionKey + '-code-verifier', JSON.stringify('inert-verifier')]]);
  if (continuation) browserJar.set('login_next', continuation);
  const writes: { table: string; row: unknown }[] = [];
  const identityRows = new Map<string, unknown>(
    linkExists ? [['google:' + email, previousGrant]] : [],
  );
  const user = {
    id: 'fixture-user',
    email,
    identities: identities.map(providerIdentity),
    ...(includeMetadata && { app_metadata: { provider: primary, providers } }),
    user_metadata: { full_name: 'Fixture Member', provider: 'github' },
  };
  const fetchFixture = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== fixtureOrigin) throw new Error('Fixture only');
    if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'pkce') {
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      const body = JSON.parse(String(init?.body));
      expect(body.auth_code === 'synthetic' && body.code_verifier === 'inert-verifier').toBe(true);
      if (exchangeResponse) return exchangeResponse();
      if (exchangeMalformed) {
        return new Response('{"provider_token": synthetic-parser-marker}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (exchangeError) {
        return Response.json(
          { code: 'bad_code_verifier', message: 'fixture error' },
          { status: 400 },
        );
      }
      const session = {
        access_token: appAccess,
        refresh_token: appRefresh,
        token_type: 'bearer',
        expires_in: 3600,
        provider_token: upstreamAccess,
        ...(hasRefresh && { provider_refresh_token: upstreamRefresh }),
        user,
      };
      return Response.json(transformExchange?.(session) ?? session);
    }
    if (
      url.pathname === '/auth/v1/token' &&
      url.searchParams.get('grant_type') === 'refresh_token'
    ) {
      expect(JSON.parse(String(init?.body)).refresh_token === appRefresh).toBe(true);
      return Response.json({
        access_token: 'fixture-next-app-access',
        refresh_token: 'fixture-next-app-refresh',
        token_type: 'bearer',
        expires_in: 3600,
        user,
      });
    }
    if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
      expect(init?.redirect).toBeUndefined();
      return Response.json({
        access_token: appAccess,
        refresh_token: appRefresh,
        token_type: 'bearer',
        expires_in: 3600,
        user,
      });
    }
    if (url.pathname === '/rest/v1/profiles' || url.pathname === '/rest/v1/user_identities') {
      const table = url.pathname.split('/').at(-1) ?? '';
      const row: unknown = JSON.parse(String(init?.body));
      writes.push({ table, row });
      if (table === 'user_identities') {
        expect(url.searchParams.get('on_conflict')).toBe('provider,external_id');
        expect(new Headers(init?.headers).get('prefer')).toContain('resolution=ignore-duplicates');
        const key = 'google:' + email;
        if (!identityRows.has(key)) identityRows.set(key, row);
      }
      return new Response(null, { status: 201 });
    }
    throw new Error('Unexpected fixture path');
  });
  vi.stubGlobal('fetch', fetchFixture);
  const url = new URL('https://hub.fixture.test/auth/callback');
  url.search = new URLSearchParams({ code: 'synthetic', next, provider: 'github' }).toString();
  const event = {
    url,
    cookies: {
      get: (name: string) => browserJar.get(name),
      delete: (name: string) => browserJar.delete(name),
      getAll: () => [...browserJar].map(([name, value]) => ({ name, value })),
      set: (name: string, value: string, options: { maxAge?: number; httpOnly?: boolean }) => {
        outgoing.push({ name, value, ...options });
        if (options.maxAge === 0) browserJar.delete(name);
        else browserJar.set(name, value);
      },
    },
  } as unknown as Parameters<typeof GET>[0];
  const readSession = () => decodeSession(browserJar.get(sessionKey) ?? '');
  const sessionWrites = () =>
    outgoing
      .filter((entry) => entry.name === sessionKey)
      .map((entry) => decodeSession(entry.value));
  return { event, outgoing, browserJar, readSession, sessionWrites, writes, identityRows, user };
}

function decodeSession(raw: string): Record<string, unknown> {
  expect(raw.startsWith('base64-')).toBe(true);
  const data: unknown = JSON.parse(
    Buffer.from(raw.slice('base64-'.length), 'base64url').toString('utf8'),
  );
  if (typeof data !== 'object' || data === null || Array.isArray(data))
    throw new Error('Unexpected Hub session format');
  return data as Record<string, unknown>;
}

function expectFields(
  session: Record<string, unknown>,
  { access = appAccess, refresh = appRefresh, upstream = false } = {},
) {
  // Compare booleans so an assertion never prints credential material.
  expect({
    nativeAccess: session.access_token === access,
    nativeRefresh: session.refresh_token === refresh,
    upstreamAccess: Object.hasOwn(session, 'provider_token'),
    upstreamRefresh: Object.hasOwn(session, 'provider_refresh_token'),
  }).toEqual({
    nativeAccess: true,
    nativeRefresh: true,
    upstreamAccess: upstream,
    upstreamRefresh: upstream,
  });
  if (upstream) {
    expect(
      session.provider_token === upstreamAccess &&
        session.provider_refresh_token === upstreamRefresh,
    ).toBe(true);
  }
}

it.each([false, true])(
  'keeps the browser Hub session and writes only identity metadata (upstream refresh present: %s)',
  async (hasRefresh) => {
    const f = createCallbackFixture({ hasRefresh });
    await expect(GET(f.event)).rejects.toMatchObject({
      status: 303,
      location: '/home?view=recent',
    });

    expect(f.outgoing.find((x) => x.name === sessionKey)?.httpOnly).toBe(false);
    expect(f.browserJar.has(sessionKey + '-code-verifier')).toBe(false);
    const session = f.readSession();
    expectFields(session);
    expect(f.sessionWrites().length).toBe(1);
    for (const written of f.sessionWrites()) expectFields(written);
    expect(session.token_type).toBe('bearer');
    expect(session.expires_in).toBe(3600);
    expect(typeof session.expires_at).toBe('number');
    expect(session.user).toEqual(f.user);
    expect(f.writes.map(({ table }) => table)).toEqual(['profiles', 'user_identities']);
    const row = f.identityRows.get('google:' + email);
    expect(row).toMatchObject({ user_id: 'fixture-user', provider: 'google', external_id: email });
    expect(row).not.toHaveProperty('scope');
    expect(row).not.toHaveProperty('secret_ciphertext');
    expect(JSON.stringify(f.writes).includes('fixture-upstream-')).toBe(false);

    const refreshed = await supabaseServer(f.event).auth.refreshSession();
    expect(refreshed.error).toBeNull();
    expectFields(f.readSession(), {
      access: 'fixture-next-app-access',
      refresh: 'fixture-next-app-refresh',
    });
    expect(f.readSession().user).toEqual(f.user);
    expect(f.writes).toHaveLength(2);
  },
);

it.each([
  { identities: ['email', 'google'], primary: 'email', linkExists: true },
  { identities: ['github'], providers: ['github', 'google'], primary: 'github' },
  { identities: ['github'], includeMetadata: false },
  { identities: [] },
])('does not persist upstream tokens when Google cannot be excluded (%j)', async (variant) => {
  const continuation = 'linkExists' in variant ? '/account?linked=google' : undefined;
  const f = createCallbackFixture({
    ...variant,
    next: 'https://peer.fixture.test/home',
    continuation,
  });
  await expect(GET(f.event)).rejects.toMatchObject({
    status: 303,
    location: continuation ?? '/home',
  });
  expect(f.browserJar.has('login_next')).toBe(false);
  expectFields(f.readSession());
  expect(JSON.stringify(f.writes).includes('fixture-upstream-')).toBe(false);
  if ('linkExists' in variant) {
    expect(f.identityRows.get('google:' + email)).toEqual(previousGrant);
    expect(f.writes.map(({ table }) => table)).toEqual(['profiles', 'user_identities']);
  } else {
    expect(f.writes).toHaveLength(0);
  }
});

it.each([['github'], ['github', 'discord']].map((identities) => ({ identities })))(
  'preserves ordinary provider credentials when GoTrue confirms only non-Google identities (%j)',
  async (variant) => {
    const f = createCallbackFixture(variant);
    await expect(GET(f.event)).rejects.toMatchObject({ status: 303 });
    expectFields(f.readSession(), { upstream: true });
    expect(f.writes).toHaveLength(0);
  },
);

it('does not set a Hub session or write identities on a failed exchange', async () => {
  const f = createCallbackFixture({ exchangeError: true });
  await expect(GET(f.event)).rejects.toMatchObject({
    status: 303,
    location: '/login?error=exchange_failed',
  });
  expect(f.browserJar.has(sessionKey)).toBe(false);
  expect(f.writes).toHaveLength(0);
});

it('retains the native password session without using the callback transport', async () => {
  const f = createCallbackFixture({ identities: ['email'] });
  const { error } = await supabaseServer(f.event).auth.signInWithPassword({
    email,
    password: 'inert-local-password',
  });
  expect(error).toBeNull();
  expectFields(f.readSession());
  expect(f.writes).toHaveLength(0);
});

it('recovers from malformed exchange JSON without logging its contents', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const f = createCallbackFixture({ exchangeMalformed: true });
    await expect(GET(f.event)).rejects.toMatchObject({
      status: 303,
      location: '/login?error=exchange_failed',
    });
    expect(f.browserJar.has(sessionKey)).toBe(false);
    expect(f.writes).toHaveLength(0);
    const rawResponseExcerptLogged = log.mock.calls
      .flat()
      .some((arg) => String(arg).includes('synthetic-'));
    expect({ rawResponseExcerptLogged }).toEqual({ rawResponseExcerptLogged: false });
  } finally {
    log.mockRestore();
  }
});

const rawDiagnosticMarker = 'synthetic-private-exchange-detail';
const genericExchangeMessage = 'Invalid OAuth exchange response.';

function hasRawDiagnostic(values: readonly unknown[]): boolean {
  return values.some((value) => String(value).includes(rawDiagnosticMarker));
}

it.each([
  {
    name: 'malformed HTTP failure',
    response: () => new Response(`{"error": ${rawDiagnosticMarker}}`, { status: 400 }),
  },
  {
    name: 'structured HTTP failure',
    response: () => Response.json({ message: rawDiagnosticMarker }, { status: 403 }),
  },
  {
    name: 'transport rejection',
    response: () => {
      throw new Error(rawDiagnosticMarker);
    },
  },
])('redacts $name before SDK error decoding, with generic route recovery', async ({ response }) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const sdk = createCallbackFixture({ exchangeResponse: response });
    const { error } = await supabaseServer(sdk.event, 'oauth-callback').auth.exchangeCodeForSession(
      'synthetic',
    );
    const fallback = createCallbackFixture({ exchangeResponse: response });
    await expect(GET(fallback.event)).rejects.toMatchObject({
      status: 303,
      location: '/login?error=exchange_failed',
    });
    const diagnostic = error as (Error & { originalError?: unknown }) | null;
    expect({
      genericSdkError: error?.message === genericExchangeMessage && error.status === 400,
      exposedRawDetail: hasRawDiagnostic([
        diagnostic,
        diagnostic?.originalError,
        diagnostic?.cause,
        ...log.mock.calls.flat(),
      ]),
      retainedLowLevelError: diagnostic?.originalError != null || diagnostic?.cause != null,
      wroteNativeSession: sdk.browserJar.has(sessionKey) || fallback.browserJar.has(sessionKey),
      mirrorWrites: sdk.writes.length + fallback.writes.length,
    }).toEqual({
      genericSdkError: true,
      exposedRawDetail: false,
      retainedLowLevelError: false,
      wroteNativeSession: false,
      mirrorWrites: 0,
    });
  } finally {
    log.mockRestore();
  }
});

it.each([
  { name: 'object instead of identity ledger', replace: { identities: { provider: 'google' } } },
  { name: 'primitive identity entry', replace: { identities: [rawDiagnosticMarker] } },
  { name: 'null identity entry', replace: { identities: [null] } },
  { name: 'identity entry without provider', replace: { identities: [{ identity_data: {} }] } },
  { name: 'malformed Hub user id', replace: { id: 42 } },
])('fails closed before cookie storage for $name', async ({ replace }) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const f = createCallbackFixture({
      transformExchange: (session) => ({
        ...session,
        user: { ...(session.user as Record<string, unknown>), ...replace },
      }),
    });
    const result: unknown = await Promise.resolve()
      .then(() => GET(f.event))
      .catch((error: unknown) => error);
    const outcome = result as { status?: number; location?: string } | undefined;
    expect({
      genericRecovery:
        outcome?.status === 303 && outcome.location === '/login?error=exchange_failed',
      wroteSession: f.browserJar.has(sessionKey),
      mirrorWrites: f.writes.length,
      loggedRawDetail: hasRawDiagnostic(log.mock.calls.flat()),
    }).toEqual({
      genericRecovery: true,
      wroteSession: false,
      mirrorWrites: 0,
      loggedRawDetail: false,
    });
  } finally {
    log.mockRestore();
  }
});

it.each([
  { name: 'non-string native access token', replace: { access_token: 42 } },
  { name: 'empty native refresh token', replace: { refresh_token: ' ' } },
  { name: 'invalid native relative expiry', replace: { expires_in: -1 } },
])('blocks a malformed native session with $name before SDK storage', async ({ replace }) => {
  const f = createCallbackFixture({
    transformExchange: (session) => ({ ...session, ...replace }),
  });
  const result: unknown = await Promise.resolve()
    .then(() => GET(f.event))
    .catch((error: unknown) => error);
  const outcome = result as { status?: number; location?: string } | undefined;
  expect({
    genericRecovery: outcome?.status === 303 && outcome.location === '/login?error=exchange_failed',
    wroteSession: f.browserJar.has(sessionKey),
    mirrorWrites: f.writes.length,
  }).toEqual({ genericRecovery: true, wroteSession: false, mirrorWrites: 0 });
});

it.each(['absent', 'null', 'flat'])(
  'accepts a compatible session when optional fields are %s',
  async (shape) => {
    const f = createCallbackFixture({
      transformExchange: (session) => {
        const user = session.user as Record<string, unknown>;
        const native = { ...session };
        delete native.user;
        delete native.token_type;
        const compatibleUser = { ...user, email: null };
        if (shape === 'flat') {
          return { ...native, ...compatibleUser, identities: [] };
        }
        return {
          ...native,
          user: {
            id: user.id,
            email: compatibleUser.email,
            ...(shape === 'null' && { identities: null }),
          },
        };
      },
    });
    await expect(GET(f.event)).rejects.toMatchObject({
      status: 303,
      location: '/home?view=recent',
    });
    expectFields(f.readSession());
    expect(f.writes.length).toBe(0);
  },
);
