function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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
      throw new Error('Unexpected Hub OAuth exchange request');
    }
    const response = await transport(input, { ...options, redirect: 'error' });
    if (!response.ok) return response;

    let body: unknown;
    try {
      body = await response.clone().json();
    } catch {
      // Auth-js logs rejected fetches. Return a stable auth error, not the
      // parser error, which can contain part of the upstream response.
      return Response.json(
        { code: 'unexpected_failure', message: 'Invalid OAuth exchange response.' },
        { status: 400 },
      );
    }
    const session = record(body);
    if (
      !session ||
      (!Object.hasOwn(session, 'provider_token') &&
        !Object.hasOwn(session, 'provider_refresh_token')) ||
      confirmsNonGoogleAccount(session.user)
    ) {
      return response;
    }

    delete session.provider_token;
    delete session.provider_refresh_token;
    // The locked SDK reads only the successful exchange JSON. Do not copy body
    // representation headers or write any cookies ourselves.
    return Response.json(session, { status: response.status });
  };
}
