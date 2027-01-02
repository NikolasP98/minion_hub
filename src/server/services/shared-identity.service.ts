import type { TenantContext } from './base';
import { supabaseAdmin } from '$server/supabase';
import { getPgClient } from '$server/db/pg-pool';
import { getGoogleCredential } from './identity.service';
import { getGoogleCredentialFromSupabase } from './supabase-credential';
import type { GoogleAdc } from './identity-secrets';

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
 * `setIdentityShareable` uses the server PostgreSQL client, for its transaction.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AvailableSharedIdentity {
  identityId: string;
  provider: string;
  externalId: string;
  displayName: string | null;
  ownerProfileId: string;
  ownerName: string | null;
  organizationId: string;
  subscribed: boolean;
}

/**
 * Shared identities the given subscriber is eligible to opt into, each flagged
 * with whether they're already subscribed. Assembled from a few scoped reads
 * (same style as listUsers) rather than one cross-table join.
 *
 * `orgId` is the caller's ACTIVE org — required. Results are constrained to
 * that single org; if the subscriber isn't a member of it, returns [].
 */
export async function listAvailableSharedIdentities(
  subscriberProfileId: string,
  orgId: string,
): Promise<AvailableSharedIdentity[]> {
  if (!UUID_RE.test(subscriberProfileId) || !UUID_RE.test(orgId)) return [];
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
      .select('identity_id')
      .eq('subscriber_profile_id', subscriberProfileId),
  ]);
  const ownerName = new Map<string, string | null>(
    ((owners ?? []) as Array<{ id: string; display_name: string | null }>).map((o) => [
      o.id,
      o.display_name,
    ]),
  );
  const subscribedIds = new Set(
    ((subs ?? []) as Array<{ identity_id: string }>).map((s) => s.identity_id),
  );

  return (
    identities as Array<{
      id: string;
      user_id: string;
      provider: string;
      external_id: string;
      display_name: string | null;
    }>
  ).map((ui) => ({
    identityId: ui.id,
    provider: ui.provider,
    externalId: ui.external_id,
    displayName: ui.display_name,
    ownerProfileId: ui.user_id,
    ownerName: ownerName.get(ui.user_id) ?? null,
    organizationId: orgByOwner.get(ui.user_id) as string,
    subscribed: subscribedIds.has(ui.id),
  }));
}

/** Subscribe the current user to a shared identity (validates availability, active-org-scoped). */
export async function subscribeToIdentity(
  subscriberProfileId: string,
  identityId: string,
  orgId: string,
): Promise<void> {
  const available = await listAvailableSharedIdentities(subscriberProfileId, orgId);
  const match = available.find((a) => a.identityId === identityId);
  if (!match) {
    // Not shareable, not in a shared org, or owned by the caller.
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
  const { data: identities, error: idErr } = await admin
    .from('user_identities')
    .select('id, user_id')
    .in('id', identityIds);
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

export interface AdminIdentityRow {
  id: string;
  provider: string;
  externalId: string;
  displayName: string | null;
  shareable: boolean;
}

/** Admin: a profile's identities with their shareable flag (for the manage UI). */
export async function listIdentitiesForAdmin(profileId: string): Promise<AdminIdentityRow[]> {
  if (!UUID_RE.test(profileId)) return [];
  const { data, error } = await supabaseAdmin()
    .from('user_identities')
    .select('id, provider, external_id, display_name, shareable')
    .eq('user_id', profileId);
  if (error) throw error;
  return (
    (data ?? []) as Array<{
      id: string;
      provider: string;
      external_id: string;
      display_name: string | null;
      shareable: boolean | null;
    }>
  ).map((r) => ({
    id: r.id,
    provider: r.provider,
    externalId: r.external_id,
    displayName: r.display_name,
    shareable: r.shareable ?? false,
  }));
}

export interface FeedGoogleCredential {
  email: string;
  adc: GoogleAdc;
  shared: boolean;
  ownerName?: string | null;
}

/**
 * Every Google credential a user's feed should pull: their OWN google identity
 * (user-scoped, always returned) plus each SHARED google identity they hold an
 * active subscription to IN THE GIVEN `orgId`.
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
  const identityIds = [
    ...new Set(((subs ?? []) as Array<{ identity_id: string }>).map((s) => s.identity_id)),
  ];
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
  const { data: profs } = await admin
    .from('profiles')
    .select('id, display_name')
    .in('id', ownerIds);
  const nameById = new Map(
    ((profs ?? []) as Array<{ id: string; display_name: string | null }>).map((p) => [
      p.id,
      p.display_name,
    ]),
  );

  for (const ownerId of ownerIds) {
    const cred = await getGoogleCredentialFromSupabase(ownerId).catch(() => null);
    if (cred) {
      out.push({
        email: cred.email,
        adc: cred.adc,
        shared: true,
        ownerName: nameById.get(ownerId) ?? null,
      });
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
 * be exposed).
 *
 * One transaction: the flag and the subscriptions change together or not at
 * all. Un-sharing ends every subscription (revocation); sharing again also ends
 * leftovers, so an earlier opt-in never returns by itself.
 */
export async function setIdentityShareable(identityId: string, shareable: boolean): Promise<void> {
  if (!UUID_RE.test(identityId)) throw new Error('identity not found');
  await getPgClient().begin(async (tx) => {
    const [identity] = await tx<Array<{ shareable: boolean; account_type: string }>>`
      select i.shareable, p.account_type
      from public.user_identities i
      join public.profiles p on p.id = i.user_id
      where i.id = ${identityId}::uuid
      for update of i
    `;
    if (!identity) throw new Error('identity not found');
    if (shareable && identity.account_type !== 'service') {
      throw new Error('only identities owned by a service account can be made shareable');
    }
    await tx`
      update public.user_identities set shareable = ${shareable}, updated_at = now()
      where id = ${identityId}::uuid
    `;
    if (!shareable || !identity.shareable) {
      await tx`delete from public.identity_subscriptions where identity_id = ${identityId}::uuid`;
    }
  });
}
