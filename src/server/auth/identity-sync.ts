import { mapGoogleIdentity, type GoTrueUserLike } from '@minion-stack/db/pg';

interface SupabaseAdminLike {
  from(table: string): {
    upsert(row: unknown, opts?: unknown): PromiseLike<{ error: unknown }>;
  };
}

/** Sync OIDC identity metadata only. Workspace grants never flow through this callback. */
export async function syncGoogleLogin(
  admin: SupabaseAdminLike,
  user: GoTrueUserLike,
  googleEmail = user.email,
): Promise<void> {
  const { profile } = mapGoogleIdentity(user, { refreshToken: null, scope: null });
  const now = new Date().toISOString();
  const { error: profileError } = await admin
    .from('profiles')
    .upsert(
      { id: profile.id, email: profile.email, display_name: profile.displayName, updated_at: now },
      { onConflict: 'id' },
    );
  if (profileError) throw new Error('Google profile sync failed');
  if (!googleEmail) return;

  // A conflict may already own a Workspace grant. Do not update its metadata,
  // ownership or credentials here, even when the provider returned a token.
  const { error: identityError } = await admin.from('user_identities').upsert(
    {
      user_id: profile.id,
      provider: 'google',
      kind: 'oauth',
      external_id: googleEmail,
      display_name: profile.displayName,
      verified_at: Date.now(),
      updated_at: now,
    },
    { onConflict: 'provider,external_id', ignoreDuplicates: true },
  );
  if (identityError) throw new Error('Google identity sync failed');
}
