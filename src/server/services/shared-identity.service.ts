import type { TenantContext } from './base';
import { supabaseAdmin } from '$server/supabase';
import { getGoogleCredential } from './identity.service';
import { getGoogleCredentialFromSupabase } from './supabase-credential';
import type { GoogleAdc } from './identity-secrets';
import { googleWorkspaceAvailability } from './google-workspace-policy';

/**
 * Shared / service accounts + per-user identity feed subscriptions.
 *
 * Model (spec 2026-06-15-shared-account-identities-design.md):
 *  - `profiles.account_type` ∈ {'person','service'} classifies an account.
 *  - `user_identities.shareable` marks which of a service account's identities
 *    other org members may pull into their own feed.
 *  - `identity_subscriptions` is the per-user opt-in: (identity, subscriber, org).
 *
 * Availability rule: a user `p` may subscribe to identity `ui` iff
 * `ui.shareable` AND `ui.user_id <> p` AND owner+`p` share an organization.
 * Sharing is org-scoped — never cross-org: every read below is constrained to
 * the caller's ACTIVE org (never "any org the user happens to belong to"),
 * because a user in multiple orgs must not see or pull credentials shared in
 * an org they aren't currently acting as.
 *
 * All reads/writes go through the service role (`supabaseAdmin`), which bypasses
 * RLS; we enforce ownership/availability here in code, matching user.service.ts.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A shared Google identity is a single grant consumed by both managed readers.
function googleSharedFeedAvailable(): boolean {
  const { gmail, calendar } = googleWorkspaceAvailability();
  return gmail && calendar;
}

export type AvailableSharedIdentity =
  | {
      identityId: string;
      subscribed: true;
      revokeOnly: true;
    }
  | {
      revokeOnly?: false;
      identityId: string;
      provider: string;
      externalId: string;
      displayName: string | null;
      ownerProfileId: string;
      ownerName: string | null;
      organizationId: string;
      subscribed: boolean;
    };

/**
 * Identities eligible for opt-in and revoke-only controls for paused subscriptions.
 * Assembled from scoped reads, matching listUsers.
 *
 * `orgId` is the caller's ACTIVE org — required. Results are constrained to
 * that single org; if the subscriber isn't a member of it, returns [].
 */
export async function listAvailableSharedIdentities(
  subscriberProfileId: string,
  orgId: string,
): Promise<AvailableSharedIdentity[]> {
  if (!UUID_RE.test(subscriberProfileId) || !UUID_RE.test(orgId)) return [];
  const googleAvailable = googleSharedFeedAvailable();
  const admin = supabaseAdmin();

  // 1. Verify the subscriber is actually a member of the active org.
  const { data: myOrgs, error: myErr } = await admin
    .from('organization_members')
    .select('organization_id')
    .eq('profile_id', subscriberProfileId)
    .eq('organization_id', orgId);
  if (myErr) throw myErr;
  if ((myOrgs ?? []).length === 0) return [];
  const myOrgIds = [orgId];

  // 2. Other members of those orgs (potential owners) + which org each is shared in.
  const { data: coMembers, error: cmErr } = await admin
    .from('organization_members')
    .select('profile_id, organization_id')
    .in('organization_id', myOrgIds);
  if (cmErr) throw cmErr;
  const orgByOwner = new Map<string, string>(); // owner profile → a shared org id
  for (const m of (coMembers ?? []) as Array<{ profile_id: string; organization_id: string }>) {
    if (m.profile_id === subscriberProfileId) continue;
    if (!orgByOwner.has(m.profile_id)) orgByOwner.set(m.profile_id, m.organization_id);
  }
  const ownerIds = [...orgByOwner.keys()];
  if (ownerIds.length === 0) return [];

  // 3. Shareable identities owned by those members.
  const { data: identities, error: idErr } = await admin
    .from('user_identities')
    .select('id, user_id, provider, external_id, display_name')
    .eq('shareable', true)
    .in('user_id', ownerIds);
  if (idErr) throw idErr;
  if (!identities || identities.length === 0) return [];

  // 4. Owner display names + the subscriber's existing subscriptions.
  const [{ data: owners }, { data: subs }] = await Promise.all([
    admin.from('profiles').select('id, display_name').in('id', ownerIds),
    admin
      .from('identity_subscriptions')
      .select('identity_id, organization_id')
      .eq('subscriber_profile_id', subscriberProfileId),
  ]);
  const ownerName = new Map<string, string | null>(
    ((owners ?? []) as Array<{ id: string; display_name: string | null }>).map((o) => [
      o.id,
      o.display_name,
    ]),
  );
  const subscriptions = (subs ?? []) as Array<{ identity_id: string; organization_id: string }>;
  const subscribedIds = new Set(subscriptions.map((subscription) => subscription.identity_id));
  const activeOrgSubscriptions = new Set(
    subscriptions
      .filter(({ organization_id }) => organization_id === orgId)
      .map(({ identity_id }) => identity_id),
  );

  return identities.flatMap<AvailableSharedIdentity>((identity) => {
    if (identity.provider === 'google' && !googleAvailable) {
      return activeOrgSubscriptions.has(identity.id)
        ? [{ identityId: identity.id, subscribed: true, revokeOnly: true }]
        : [];
    }
    return [
      {
        identityId: identity.id,
        provider: identity.provider,
        externalId: identity.external_id,
        displayName: identity.display_name,
        ownerProfileId: identity.user_id,
        ownerName: ownerName.get(identity.user_id) ?? null,
        organizationId: orgId,
        subscribed: subscribedIds.has(identity.id),
      },
    ];
  });
}

/** Subscribe the current user to a shared identity (validates availability, active-org-scoped). */
export async function subscribeToIdentity(
  subscriberProfileId: string,
  identityId: string,
  orgId: string,
): Promise<void> {
  const available = await listAvailableSharedIdentities(subscriberProfileId, orgId);
  const match = available.find((identity) => identity.identityId === identityId);
  if (!match || match.revokeOnly) {
    throw new Error('identity is not available to subscribe');
  }
  const { error } = await supabaseAdmin().from('identity_subscriptions').upsert(
    {
      identity_id: identityId,
      subscriber_profile_id: subscriberProfileId,
      organization_id: match.organizationId,
    },
    { onConflict: 'identity_id,subscriber_profile_id' },
  );
  if (error) throw error;
}

/** Unsubscribe the current user from a shared identity. Scoped to the caller. */
export async function unsubscribeFromIdentity(
  subscriberProfileId: string,
  identityId: string,
): Promise<void> {
  const { error } = await supabaseAdmin()
    .from('identity_subscriptions')
    .delete()
    .eq('subscriber_profile_id', subscriberProfileId)
    .eq('identity_id', identityId);
  if (error) throw error;
}

/**
 * All subscriptions within an org, collapsed to (subscriber → owning service
 * account) edges for the overview graph. One edge per distinct pair even if a
 * subscriber pulls several identities from the same owner.
 */
export async function listOrgSubscriptionEdges(
  ctx: TenantContext,
): Promise<Array<{ subscriberProfileId: string; ownerProfileId: string }>> {
  const admin = supabaseAdmin();
  const { data: subs, error } = await admin
    .from('identity_subscriptions')
    .select('subscriber_profile_id, identity_id')
    .eq('organization_id', ctx.tenantId);
  if (error) throw error;
  const rows = (subs ?? []) as Array<{ subscriber_profile_id: string; identity_id: string }>;
  if (rows.length === 0) return [];

  // Resolve each identity → its owning profile.
  const identityIds = [...new Set(rows.map((r) => r.identity_id))];
  const ownerQuery = admin.from('user_identities').select('id, user_id').in('id', identityIds);
  if (!googleSharedFeedAvailable()) ownerQuery.neq('provider', 'google');
  const { data: identities, error: idErr } = await ownerQuery;
  if (idErr) throw idErr;
  const ownerByIdentity = new Map<string, string>(
    ((identities ?? []) as Array<{ id: string; user_id: string }>).map((i) => [i.id, i.user_id]),
  );

  const seen = new Set<string>();
  const edges: Array<{ subscriberProfileId: string; ownerProfileId: string }> = [];
  for (const r of rows) {
    const owner = ownerByIdentity.get(r.identity_id);
    if (!owner) continue;
    const key = `${r.subscriber_profile_id}->${owner}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ subscriberProfileId: r.subscriber_profile_id, ownerProfileId: owner });
  }
  return edges;
}

export type AdminIdentityRow =
  | {
      id: string;
      shareable: true;
      revokeOnly: true;
    }
  | {
      revokeOnly?: false;
      id: string;
      provider: string;
      externalId: string;
      displayName: string | null;
      shareable: boolean;
    };

/** Admin: manageable identities or revoke-only controls for paused shares. */
export async function listIdentitiesForAdmin(profileId: string): Promise<AdminIdentityRow[]> {
  if (!UUID_RE.test(profileId)) return [];
  const { data, error } = await supabaseAdmin()
    .from('user_identities')
    .select('id, provider, external_id, display_name, shareable')
    .eq('user_id', profileId);
  if (error) throw error;
  const googleAvailable = googleSharedFeedAvailable();
  return (data ?? []).flatMap<AdminIdentityRow>((row) => {
    if (row.provider === 'google' && !googleAvailable) {
      return row.shareable ? [{ id: row.id, shareable: true, revokeOnly: true }] : [];
    }
    return [
      {
        id: row.id,
        provider: row.provider,
        externalId: row.external_id,
        displayName: row.display_name,
        shareable: row.shareable ?? false,
      },
    ];
  });
}

export interface FeedGoogleCredential {
  email: string;
  adc: GoogleAdc;
  shared: boolean;
  ownerName?: string | null;
}

/**
 * When the combined Google feed is available, resolve the user's own Google
 * identity and each shared Google identity they subscribe to in `orgId`.
 *
 * This is the pull-time authorization point (spec §4): a shared identity is
 * resolved only while `shareable = true` AND a subscription row exists tagged
 * to `orgId`, so revoking either (admin un-shares, or user unsubscribes) drops
 * it on the next resolve. Returns decrypted ADC blobs — the hub is the sole
 * key holder; the gateway only ever receives the resolved list over the
 * server-token channel.
 *
 * `orgId` is OPTIONAL and fails CLOSED: when omitted, only the own identity is
 * returned — no shared identity from ANY org. A caller must name the active
 * org to receive shared credentials; it must never receive another org's
 * credentials just because the caller didn't specify one.
 */
export async function resolveFeedGoogleCredentials(
  ctx: TenantContext,
  userId: string,
  orgId?: string,
): Promise<FeedGoogleCredential[]> {
  if (!googleSharedFeedAvailable()) return [];
  const out: FeedGoogleCredential[] = [];

  const own = await getGoogleCredential(ctx, userId).catch(() => null);
  if (own) out.push({ email: own.email, adc: own.adc, shared: false });

  if (!UUID_RE.test(userId)) return out;
  if (!orgId || !UUID_RE.test(orgId)) return out; // fail closed: no org named, no shared identities

  const admin = supabaseAdmin();

  const { data: subs } = await admin
    .from('identity_subscriptions')
    .select('identity_id')
    .eq('subscriber_profile_id', userId)
    .eq('organization_id', orgId);
  const identityIds = [...new Set(((subs ?? []) as Array<{ identity_id: string }>).map((s) => s.identity_id))];
  if (identityIds.length === 0) return out;

  // Only still-shareable google identities qualify (authorization).
  const { data: ids } = await admin
    .from('user_identities')
    .select('id, user_id')
    .in('id', identityIds)
    .eq('provider', 'google')
    .eq('shareable', true);
  const owners = (ids ?? []) as Array<{ id: string; user_id: string }>;
  if (owners.length === 0) return out;

  const ownerIds = [...new Set(owners.map((o) => o.user_id))];
  const { data: profs } = await admin.from('profiles').select('id, display_name').in('id', ownerIds);
  const nameById = new Map(
    ((profs ?? []) as Array<{ id: string; display_name: string | null }>).map((p) => [p.id, p.display_name]),
  );

  for (const ownerId of ownerIds) {
    const cred = await getGoogleCredentialFromSupabase(ownerId).catch(() => null);
    if (cred) {
      out.push({ email: cred.email, adc: cred.adc, shared: true, ownerName: nameById.get(ownerId) ?? null });
    }
  }
  return out;
}

/** Admin: classify a profile as a person or a shared service account. */
export async function setAccountType(
  profileId: string,
  accountType: 'person' | 'service',
): Promise<void> {
  const { error } = await supabaseAdmin()
    .from('profiles')
    .update({ account_type: accountType, updated_at: new Date().toISOString() })
    .eq('id', profileId);
  if (error) throw error;
}

/**
 * Admin: flip an identity's shareable flag. Guard — an identity may only be made
 * shareable when its owner is a `service` account (so personal identities can't
 * be exposed). Turning it OFF also removes any subscriptions to it (revocation).
 */
export async function setIdentityShareable(identityId: string, shareable: boolean): Promise<void> {
  const admin = supabaseAdmin();
  if (shareable) {
    const { data: ui, error: uiErr } = await admin
      .from('user_identities')
      .select('user_id, provider')
      .eq('id', identityId)
      .maybeSingle();
    if (uiErr) throw uiErr;
    if (!ui?.user_id) throw new Error('identity not found');
    if (ui.provider === 'google' && !googleSharedFeedAvailable()) {
      throw new Error('identity not found');
    }
    const ownerId = ui.user_id;
    const { data: owner, error: oErr } = await admin
      .from('profiles')
      .select('account_type')
      .eq('id', ownerId)
      .maybeSingle();
    if (oErr) throw oErr;
    if ((owner as { account_type: string } | null)?.account_type !== 'service') {
      throw new Error('only identities owned by a service account can be made shareable');
    }
  }

  const { error } = await admin
    .from('user_identities')
    .update({ shareable, updated_at: new Date().toISOString() })
    .eq('id', identityId);
  if (error) throw error;

  // Revoke dependent subscriptions when un-sharing (FK has no trigger for this).
  if (!shareable) {
    await admin.from('identity_subscriptions').delete().eq('identity_id', identityId);
  }
}
