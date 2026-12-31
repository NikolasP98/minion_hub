import { mapGoogleIdentity, type GoTrueUserLike } from '@minion-stack/db/pg';

interface SupabaseAdminLike {
  from(table: string): {
    // Supabase's upsert returns a thenable builder; it only executes when awaited.
    upsert(row: unknown, opts?: unknown): PromiseLike<{ error: unknown }>;
  };
}

/**
 * Ensure canonical profile + google user_identities rows after OAuth login.
 * Identity metadata only: a login never stores or changes a Google credential.
 */
export async function syncGoogleLogin(
  admin: SupabaseAdminLike,
  user: GoTrueUserLike,
): Promise<void> {
  const { profile, identity } = mapGoogleIdentity(user, { refreshToken: null, scope: null });
  const now = new Date().toISOString();

  const profileRes = await admin
    .from('profiles')
    .upsert(
      { id: profile.id, email: profile.email, display_name: profile.displayName, updated_at: now },
      { onConflict: 'id' },
    );
  if (profileRes.error) throw new Error('Google profile sync failed');
  if (!user.email) return;

  // An existing row may hold a credential, so a conflict leaves the whole row alone.
  const identityRes = await admin.from('user_identities').upsert(
    {
      user_id: identity.userId,
      provider: identity.provider,
      kind: identity.kind,
      external_id: identity.externalId,
      display_name: identity.displayName,
      verified_at: Date.now(),
      updated_at: now,
    },
    { onConflict: 'provider,external_id', ignoreDuplicates: true },
  );
  if (identityRes.error) throw new Error('Google identity sync failed');
}
