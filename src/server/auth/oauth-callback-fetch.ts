function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validatedExchangeUser(
  session: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const { access_token, refresh_token, expires_in, expires_at, token_type } = session;
  if (
    !hasText(access_token) ||
    !hasText(refresh_token) ||
    typeof expires_in !== 'number' ||
    !Number.isFinite(expires_in) ||
    expires_in <= 0 ||
    (expires_at != null &&
      (typeof expires_at !== 'number' || !Number.isFinite(expires_at) || expires_at < 0)) ||
    (token_type != null && !hasText(token_type))
  ) {
    return undefined;
  }

  // This matches the locked SDK's fallback for legacy responses with a flat user.
  const user = record(session.user ?? session);
  if (!user || !hasText(user.id) || (user.email != null && typeof user.email !== 'string')) {
    return undefined;
  }

  // Missing/null optional ledgers are ambiguous for upstream credentials, not a
  // broken Hub session. A supplied ledger must not be able to throw in the
  // callback's identity lookup after auth-js has staged the session.
  const identities = user.identities;
  if (
    identities != null &&
    (!Array.isArray(identities) ||
      !identities.every((value: unknown) => {
        const identity = record(value);
        return (
          identity &&
          hasText(identity.provider) &&
          (identity.identity_data == null || record(identity.identity_data) !== undefined)
        );
      }))
  ) {
    return undefined;
  }
  return user;
}

function invalidExchange(): Response {
  return Response.json(
    { code: 'unexpected_failure', message: 'Invalid OAuth exchange response.' },
    { status: 400 },
  );
}

function nonGoogleProvider(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_:-]*$/.test(value) && value !== 'google';
}

function confirmsNonGoogleAccount(value: unknown): boolean {
  const user = record(value);
  const metadata = record(user?.app_metadata);
  const primary: unknown = metadata?.provider;
  const providers: unknown = metadata?.providers;
  const identities: unknown = user?.identities;
  if (
    !nonGoogleProvider(primary) ||
    !Array.isArray(providers) ||
    !providers.every(nonGoogleProvider) ||
    !Array.isArray(identities)
  ) {
    return false;
  }

  // Primary provider describes the account, not the current exchange. Keep upstream
  // credentials only if GoTrue's complete provider and identity records agree and
  // exclude Google. An inconsistent, missing or mixed account is ambiguous.
  const observed = new Set<unknown>(
    identities.map((identity: unknown) => record(identity)?.provider),
  );
  return (
    observed.has(primary) &&
    observed.size === new Set(providers).size &&
    providers.every((provider) => observed.has(provider))
  );
}

/** Callback-scoped SDK transport. Auth-js persists the exchange JSON before returning. */
export function oauthCallbackFetch(supabaseUrl: string, transport: typeof fetch): typeof fetch {
  const endpoint = new URL(
    'auth/v1/token?grant_type=pkce',
    `${supabaseUrl.trim().replace(/\/+$/, '')}/`,
  ).href;

  return async (input, options) => {
    const request = input instanceof Request ? input : undefined;
    const url = request?.url ?? String(input);
    if (url !== endpoint || (options?.method ?? request?.method) !== 'POST') {
      return invalidExchange();
    }
    try {
      const response = await transport(input, { ...options, redirect: 'error' });
      if (!response.ok) return invalidExchange();

      const body: unknown = await response.clone().json();
      const session = record(body);
      if (!session) return invalidExchange();
      const user = validatedExchangeUser(session);
      if (!user) return invalidExchange();
      if (
        (!Object.hasOwn(session, 'provider_token') &&
          !Object.hasOwn(session, 'provider_refresh_token')) ||
        confirmsNonGoogleAccount(user)
      ) {
        return response;
      }

      delete session.provider_token;
      delete session.provider_refresh_token;
      // The locked SDK reads only the successful exchange JSON. Do not copy body
      // representation headers or write any cookies ourselves.
      return Response.json(session, { status: response.status });
    } catch {
      // Auth-js logs rejected fetches. Do not return transport or parser errors,
      // which may include details from the upstream response.
      return invalidExchange();
    }
  };
}
