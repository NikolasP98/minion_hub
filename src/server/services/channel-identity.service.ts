import { and, eq, inArray, sql } from 'drizzle-orm';
import { userIdentities } from '../db/schema/user-identities';
import { newId, nowMs } from '$server/db/utils';
import type { TenantContext } from './base';
import type { CoreCtx } from '$server/auth/core-ctx';

/** A channel identity entry as returned by the service. */
export interface ChannelIdentityEntry {
  id: string;
  userId: string;
  channel: string;
  channelUserId: string;
  displayName: string | null;
  verifiedAt: number | null;
  createdAt: number;
}

/**
 * Channel identities are stored in the unified `user_identities` table with
 * kind='channel' (provider=<channel>, externalId=<channelUserId>). These
 * projections preserve the legacy ChannelIdentityEntry shape the gateway
 * consumes, so the channel→user mapping keeps working unchanged.
 */
const channelProjection = {
  id: userIdentities.id,
  userId: userIdentities.userId,
  channel: userIdentities.provider,
  channelUserId: userIdentities.externalId,
  displayName: userIdentities.displayName,
  verifiedAt: userIdentities.verifiedAt,
  createdAt: userIdentities.createdAt,
};

/**
 * List all channel identity mappings.
 * Used by the gateway on startup to fetch the full mapping table.
 */
export async function listChannelIdentities(ctx: TenantContext): Promise<ChannelIdentityEntry[]> {
  return ctx.db
    .select(channelProjection)
    .from(userIdentities)
    .where(eq(userIdentities.kind, 'channel'));
}

/**
 * Get channel identities for a specific user — from the canonical Supabase
 * `user_identities` vault (keyed by profile uuid, resolved from the passed
 * legacy id or uuid). The Turso `ctx` is no longer read here; the param is kept
 * for call-site compatibility. Dynamic import avoids a service import cycle.
 */
export async function getChannelIdentitiesForUser(
  _ctx: TenantContext,
  userId: string,
): Promise<ChannelIdentityEntry[]> {
  const { listChannelIdentitiesFromSupabase } = await import('./supabase-credential');
  return listChannelIdentitiesFromSupabase(userId);
}

/** A channel identity enriched with the owning hub user's name (for pickers). */
export interface ChannelIdentityPick {
  id: string;
  channel: string;
  channelUserId: string;
  displayName: string | null;
  userName: string | null;
  verifiedAt: number | null;
}

/**
 * List channel identities joined with the owning hub user's name — for the flow
 * editor's "Registered" destination picker, which shows WHO (the person), not
 * the raw channel id. Label preference downstream: channel displayName → user
 * name → channelUserId.
 */
export async function listChannelIdentitiesForPicker(
  ctx: TenantContext,
  core: CoreCtx,
): Promise<ChannelIdentityPick[]> {
  if (ctx.tenantId !== core.tenantId) return [];
  type MemberIdentity = ChannelIdentityPick & { memberId: string };
  // The canonical identity vault has self-read RLS. Use an explicit current
  // membership join for the org picker and select only its public columns.
  const members = (await core.db.execute(sql`
    select member.profile_id as "memberId", identity.id, identity.provider as channel,
      identity.external_id as "channelUserId", identity.display_name as "displayName",
      profile.display_name as "userName", identity.verified_at as "verifiedAt"
    from organization_members member
    join profiles profile on profile.id = member.profile_id
    left join user_identities identity on identity.user_id = profile.id and identity.kind = 'channel'
    where member.organization_id = ${core.tenantId}
  `)) as unknown as Array<Omit<MemberIdentity, 'id'> & { id: string | null }>;
  const names = new Map(members.map((row) => [row.memberId, row.userName]));
  if (!names.size) return [];
  const key = (row: ChannelIdentityPick) => `${row.channel}:${row.channelUserId}`;
  const visible = new Map<string, ChannelIdentityPick>();
  for (const { memberId: _memberId, ...row } of members) {
    if (row.id) visible.set(key({ ...row, id: row.id }), { ...row, id: row.id });
  }

  // Older signed link pages still write into the legacy vault. Only current
  // members' legacy rows are eligible, and canonical rows take precedence.
  const legacy = await ctx.db
    .select(channelProjection)
    .from(userIdentities)
    .where(
      and(eq(userIdentities.kind, 'channel'), inArray(userIdentities.userId, [...names.keys()])),
    );
  for (const { id, channel, channelUserId, displayName, userId, verifiedAt } of legacy) {
    const entry = {
      id,
      channel,
      channelUserId,
      displayName,
      userName: names.get(userId) ?? null,
      verifiedAt,
    };
    if (!visible.has(key(entry))) visible.set(key(entry), entry);
  }
  return [...visible.values()];
}

/**
 * Link a channel identity to a user.
 * Upserts on (provider, externalId) unique constraint.
 */
export async function linkChannelIdentity(
  ctx: TenantContext,
  params: {
    userId: string;
    channel: string;
    channelUserId: string;
    displayName?: string;
  },
): Promise<string> {
  const id = newId();
  const now = nowMs();

  await ctx.db
    .insert(userIdentities)
    .values({
      id,
      userId: params.userId,
      provider: params.channel,
      kind: 'channel',
      externalId: params.channelUserId,
      displayName: params.displayName ?? null,
      scope: null,
      secretCiphertext: null,
      secretIv: null,
      expiresAt: null,
      verifiedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [userIdentities.provider, userIdentities.externalId],
      set: {
        userId: params.userId,
        displayName: params.displayName ?? null,
        updatedAt: now,
      },
    });

  return id;
}

/**
 * Unlink a channel identity by ID.
 */
export async function unlinkChannelIdentity(ctx: TenantContext, id: string): Promise<void> {
  await ctx.db.delete(userIdentities).where(eq(userIdentities.id, id));
}

/**
 * Unlink all channel identities for a user on a specific channel.
 */
export async function unlinkChannelIdentitiesByChannel(
  ctx: TenantContext,
  userId: string,
  channel: string,
): Promise<void> {
  await ctx.db
    .delete(userIdentities)
    .where(
      and(
        eq(userIdentities.userId, userId),
        eq(userIdentities.kind, 'channel'),
        eq(userIdentities.provider, channel),
      ),
    );
}
