/** Only OIDC identity scopes. No offline, incremental, or forced consent. */
export function googleIdentityOptions(redirectTo: string) {
  return {
    redirectTo,
    scopes: 'openid email profile',
    queryParams: { include_granted_scopes: 'false' },
  };
}
