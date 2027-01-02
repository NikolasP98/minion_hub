import { memoRequest } from '$server/db/request-memo';
import { eq, and, or, sql, desc } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { encrypt, decrypt } from '$server/auth/crypto';
import { gateway, userGateway } from '@minion-stack/db/pg';

/**
 * Resolve a server identifier — the legacy Turso server id carried in
 * `/api/servers/[id]/*` URLs (or already a gateway uuid) — to the Supabase
 * `gateway.id`. The bridge is `gateway.legacy_server_id` (populated from the
 * canonical cloud-Turso server ids during the gateway data migration).
 * Returns null if nothing bridges that id. Cached with a 24h TTL —
 * gateway↔server mappings are effectively immutable, but a TTL keeps a deleted
 * or remapped gateway from resolving to a stale id forever.
 */
const _ID_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const _gatewayIdCache = new Map<string, { value: string; expires: number }>();

export async function resolveGatewayId(serverId: string): Promise<string | null> {
  const hit = _gatewayIdCache.get(serverId);
  if (hit && hit.expires > Date.now()) return hit.value;
  const [row] = await getCoreDb()
    .select({ id: gateway.id })
    .from(gateway)
    // id::text so a non-uuid serverId can't raise an invalid-uuid error.
    .where(or(eq(gateway.legacyServerId, serverId), sql`${gateway.id}::text = ${serverId}`))
    .limit(1);
  if (!row) return null;
  _gatewayIdCache.set(serverId, { value: row.id, expires: Date.now() + _ID_CACHE_TTL_MS });
  return row.id;
}

/**
 * Reverse of `resolveGatewayId`: a gateway.id → the legacy Turso server id it
 * bridges (gateway.legacy_server_id), falling back to the gateway id itself.
 * For services that read a pg row keyed by gateway_id but must echo the
 * serverId the frontend keys by (when the caller didn't supply it).
 */
const _serverIdCache = new Map<string, { value: string; expires: number }>();

export async function resolveServerId(gatewayId: string): Promise<string> {
  const hit = _serverIdCache.get(gatewayId);
  if (hit && hit.expires > Date.now()) return hit.value;
  const [row] = await getCoreDb()
    .select({ legacyServerId: gateway.legacyServerId })
    .from(gateway)
    .where(eq(gateway.id, gatewayId))
    .limit(1);
  const serverId = row?.legacyServerId ?? gatewayId;
  _serverIdCache.set(gatewayId, { value: serverId, expires: Date.now() + _ID_CACHE_TTL_MS });
  return serverId;
}

/** Build channel a gateway row serves (spec 2026-07-19 §D2). */
export type GatewayChannel = 'dev' | 'prd';

export const GATEWAY_CHANNELS: readonly GatewayChannel[] = ['dev', 'prd'];

export function isGatewayChannel(v: unknown): v is GatewayChannel {
  return v === 'dev' || v === 'prd';
}

/**
 * `channel` is read as a raw expression, NOT as a column on the shared
 * `@minion-stack/db` drizzle table — deliberately.
 *
 * Drizzle expands `.select()` over a schema object into an explicit column
 * list, so adding `channel` to the shared table definition would put
 * `"gateway"."channel"` into EVERY query in every consumer the moment the
 * package is rebuilt, and each one would 500 until the migration landed. That
 * exact failure mode took /finances down on 2026-07-19
 * (`additive-column-breaks-identity-select`).
 *
 * `to_jsonb(row) ->> 'channel'` returns NULL when the column does not exist
 * yet, so the pre-migration state degrades to `'prd'` — the default the
 * migration itself backfills — instead of erroring. Once
 * `20260719210000_gateway_channel_lease.sql` is applied everywhere this can
 * become a plain column reference.
 */
const channelExpr = sql<GatewayChannel>`coalesce(to_jsonb(${gateway}) ->> 'channel', 'prd')`;

/**
 * TOTAL order for any multi-row gateway pick: preferred channel, then oldest,
 * then id. Every clause matters.
 *
 * `created_at` alone is NOT a total order — PINONITE's dev and prd rows were
 * inserted in the same transaction and therefore share a `created_at` to the
 * microsecond, so the tiebreak fell to Postgres heap order and a server-side
 * RPC could land on the protopi DEV gateway instead of netcup PRD. `id` is the
 * primary key, so appending it makes the order total and the pick reproducible.
 *
 * The channel clause comes FIRST because a wrong channel is a worse outcome
 * than a wrong instance: `preferred` defaults to `'prd'` everywhere, so the
 * only way to reach `dev` is to ask for it explicitly.
 */
function channelFirst(preferred: GatewayChannel) {
  return sql`(${channelExpr} = ${preferred}) desc`;
}

export interface GatewayInput {
  name: string;
  url: string;
  /** Plain-text token — sealed before storage. */
  token: string;
  profileId: string;
  /** Active organization assigned to this gateway row. */
  orgId: string;
  isDefault?: boolean;
}

export interface GatewayRow {
  id: string;
  name: string;
  url: string;
  authMode: string;
  createdAt: Date;
}

export async function createGateway(input: GatewayInput): Promise<{ id: string }> {
  const db = getCoreDb();
  const { ciphertext, iv } = encrypt(input.token);
  const [row] = await db
    .insert(gateway)
    .values({
      name: input.name,
      url: input.url,
      tokenCiphertext: ciphertext,
      tokenIv: iv,
      orgId: input.orgId,
    })
    .returning({ id: gateway.id });
  if (!row) throw new Error('createGateway: insert returned no rows');
  await db.insert(userGateway).values({
    profileId: input.profileId,
    gatewayId: row.id,
    isDefault: input.isDefault ?? true,
  });
  return { id: row.id };
}

export async function listGatewaysForAdmin(): Promise<GatewayRow[]> {
  const db = getCoreDb();
  const rows = await db
    .select({
      id: gateway.id,
      name: gateway.name,
      url: gateway.url,
      authMode: gateway.authMode,
      createdAt: gateway.createdAt,
    })
    .from(gateway)
    .orderBy(gateway.createdAt);
  return rows as GatewayRow[];
}

export async function listGatewaysForOrgAdmin(orgId: string): Promise<GatewayRow[]> {
  const db = getCoreDb();
  const rows = await db
    .select({
      id: gateway.id,
      name: gateway.name,
      url: gateway.url,
      authMode: gateway.authMode,
      createdAt: gateway.createdAt,
    })
    .from(gateway)
    .where(eq(gateway.orgId, orgId))
    .orderBy(gateway.createdAt);
  return rows as GatewayRow[];
}

export async function deleteGateway(id: string): Promise<void> {
  await getCoreDb().delete(gateway).where(eq(gateway.id, id));
}

export interface GatewayUpdateInput {
  name?: string;
  url?: string;
  token?: string;
  lastConnectedAt?: number | null;
}

/**
 * Update a canonical gateway through the legacy server id carried by the Hub
 * client. Both id and organization are applied to the mutation itself so the
 * preceding authorization lookup is not the only tenant boundary.
 */
export async function updateGatewayForOrgByServerId(
  serverId: string,
  orgId: string,
  updates: GatewayUpdateInput,
): Promise<string | null> {
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) return null;

  const now = new Date();
  const set: Record<string, unknown> = { updatedAt: now };
  if (typeof updates.name === 'string') set.name = updates.name;
  if (typeof updates.url === 'string') set.url = updates.url;
  if (updates.lastConnectedAt === null) set.lastConnectedAt = null;
  else if (
    typeof updates.lastConnectedAt === 'number' &&
    Number.isFinite(updates.lastConnectedAt)
  ) {
    set.lastConnectedAt = new Date(updates.lastConnectedAt);
  }
  if (typeof updates.token === 'string' && updates.token.length > 0) {
    const sealed = encrypt(updates.token);
    set.tokenCiphertext = sealed.ciphertext;
    set.tokenIv = sealed.iv;
  }

  const rows = await getCoreDb()
    .update(gateway)
    .set(set)
    .where(and(eq(gateway.id, gatewayId), eq(gateway.orgId, orgId)))
    .returning({ id: gateway.id });
  return rows[0]?.id ?? null;
}

export async function deleteGatewayForOrgByServerId(
  serverId: string,
  orgId: string,
): Promise<string | null> {
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) return null;
  const rows = await getCoreDb()
    .delete(gateway)
    .where(and(eq(gateway.id, gatewayId), eq(gateway.orgId, orgId)))
    .returning({ id: gateway.id });
  return rows[0]?.id ?? null;
}

/** Host row in the shape the frontend + still-Turso `/api/servers/[id]/*` routes
 * expect: `id` is the legacy Turso server id (bridged via gateway.legacy_server_id)
 * so server-scoped routes keep resolving, and `lastConnectedAt` is epoch-ms. */
export interface UserHostRow {
  id: string;
  name: string;
  url: string;
  lastConnectedAt: number | null;
  /** Org currently ASSIGNED to this gateway instance (per-org volume tenancy
   * spec §3.4) — a mutable lease read-model, not ownership. Null = shared/
   * default pool. */
  orgId: string | null;
  /** Build channel this row serves. Pre-migration rows read as 'prd'. */
  channel: GatewayChannel;
}

/**
 * List the hosts visible to a user, from Supabase `gateway` (+ `user_gateway`
 * for non-admins). Replaces the Turso `servers`/`user_servers` read in
 * `loadHostsForUser` — keyed by the profile uuid, never the legacy id.
 *
 * Visibility is ACTIVE ORG first, then the user link:
 *   - no active org        → []          (fail closed)
 *   - admin                → the active org's rows
 *   - non-admin            → the active org's rows the user is linked to
 *   - non-admin, no profile → []
 *
 * ⚠️ Admin is NOT a cross-org escape hatch here. The previous behavior ("admin →
 * all gateways in the project") is precisely the fail-open shape that let one
 * org see another's channels (`channel-identity-org-scoping-failopen`). An admin
 * of org A switching to org B sees org B's rows and no others; to reach org A's
 * gateways they switch back.
 *
 * ⚠️ `user_gateway` currently links all 7 users to both legacy rows. That sprawl
 * is now harmless — the org predicate is ANDed, not ORed — but it is still worth
 * pruning (see supabase/scripts/2026-07-19-gateway-channel-repoint.sql §7).
 */
export async function listGatewayHostsForUser(
  profileId: string | null,
  isAdmin: boolean,
  orgId: string | null,
): Promise<UserHostRow[]> {
  // Fail closed. An absent active org is not "show everything" — that is how a
  // hand-crafted request reaches a channel the caller's org does not have.
  if (!orgId) return [];
  const db = getCoreDb();
  const cols = {
    id: gateway.id,
    legacyServerId: gateway.legacyServerId,
    name: gateway.name,
    url: gateway.url,
    lastConnectedAt: gateway.lastConnectedAt,
    orgId: gateway.orgId,
    channel: channelExpr,
  };
  const rows = isAdmin
    ? await db
        .select(cols)
        .from(gateway)
        .where(eq(gateway.orgId, orgId))
        .orderBy(gateway.createdAt, gateway.id)
    : profileId
      ? await db
          .select(cols)
          .from(gateway)
          .innerJoin(userGateway, eq(userGateway.gatewayId, gateway.id))
          .where(and(eq(userGateway.profileId, profileId), eq(gateway.orgId, orgId)))
          .orderBy(gateway.createdAt, gateway.id)
      : [];
  return rows.map((r) => ({
    id: r.legacyServerId ?? r.id,
    name: r.name,
    url: r.url,
    lastConnectedAt: r.lastConnectedAt ? r.lastConnectedAt.getTime() : null,
    orgId: r.orgId ?? null,
    channel: isGatewayChannel(r.channel) ? r.channel : 'prd',
  }));
}

/** Candidate instance for a (org, channel) pair — the resolver's input set. */
export interface ChannelCandidate {
  gatewayId: string;
  serverId: string;
  name: string;
  url: string;
  token: string;
}

/**
 * Every gateway row assigned to `(orgId, channel)`, oldest first, with tokens
 * decrypted. The fail-closed authority behind both the picker and the lease
 * resolver: an org with no row for a channel gets `[]` and therefore cannot
 * select it, no matter what the client asks for.
 *
 * Tokenless rows are excluded — a row we cannot authenticate to is not a
 * candidate, and returning it would surface as a confusing NOT_PAIRED close
 * rather than "this channel is unavailable".
 */
export async function listChannelCandidates(
  orgId: string,
  channel: GatewayChannel,
): Promise<ChannelCandidate[]> {
  const rows = await getCoreDb()
    .select({
      id: gateway.id,
      legacyServerId: gateway.legacyServerId,
      name: gateway.name,
      url: gateway.url,
      tokenCiphertext: gateway.tokenCiphertext,
      tokenIv: gateway.tokenIv,
      channel: channelExpr,
    })
    .from(gateway)
    .where(eq(gateway.orgId, orgId))
    .orderBy(gateway.createdAt, gateway.id);
  return rows
    .filter((r) => (isGatewayChannel(r.channel) ? r.channel : 'prd') === channel)
    .filter((r) => r.tokenCiphertext)
    .map((r) => ({
      gatewayId: r.id,
      serverId: r.legacyServerId ?? r.id,
      name: r.name,
      url: r.url,
      // token_iv='' means the ciphertext IS the plaintext token (legacy row).
      token: r.tokenIv ? decrypt(r.tokenCiphertext, r.tokenIv) : r.tokenCiphertext,
    }));
}

/** Complete org inventory, with build channels in display order. */
export async function getOrgGatewayInventory(
  orgId: string | null,
): Promise<{ channels: GatewayChannel[]; singleGateway: boolean }> {
  if (!orgId) return { channels: [], singleGateway: false };
  return memoRequest(`org-gateway-inventory:${orgId}`, async () => {
    const rows = await getCoreDb()
      .select({ channel: channelExpr })
      .from(gateway)
      .where(eq(gateway.orgId, orgId));
    const present = new Set(rows.map((r) => (isGatewayChannel(r.channel) ? r.channel : 'prd')));
    return {
      channels: (['prd', 'dev'] as const).filter((c) => present.has(c)),
      singleGateway: rows.length === 1,
    };
  });
}

export async function listOrgChannels(orgId: string | null): Promise<GatewayChannel[]> {
  return (await getOrgGatewayInventory(orgId)).channels;
}

/**
 * True when `serverId` resolves to a gateway row assigned to `orgId`. The
 * server-side gate on `/api/servers/[id]/*`: UI-only gating is a bug, and
 * "admin" is not an exemption (see `listGatewayHostsForUser`).
 */
export async function gatewayBelongsToOrg(
  serverId: string,
  orgId: string | null,
): Promise<boolean> {
  if (!orgId) return false;
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) return false;
  const [row] = await getCoreDb()
    .select({ id: gateway.id })
    .from(gateway)
    .where(and(eq(gateway.id, gatewayId), eq(gateway.orgId, orgId)))
    .limit(1);
  return !!row;
}

/**
 * Return the decrypted token for a gateway identified by a server id (legacy
 * Turso id or gateway uuid) only when it belongs to the active organization.
 * Used by the /api/servers/[id]/token endpoint so it reads from Supabase after
 * the Turso→Supabase cutover without a check/read reassignment race.
 * Returns null when the id doesn't resolve, belongs to another org, or has no
 * token.
 */
export async function getGatewayTokenByServerId(
  serverId: string,
  orgId: string,
): Promise<string | null> {
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) return null;
  const [row] = await getCoreDb()
    .select({ tokenCiphertext: gateway.tokenCiphertext, tokenIv: gateway.tokenIv })
    .from(gateway)
    .where(and(eq(gateway.id, gatewayId), eq(gateway.orgId, orgId)))
    .limit(1);
  if (!row?.tokenCiphertext) return null;
  // token_iv='' means the ciphertext IS the plaintext token (legacy unencrypted row).
  if (!row.tokenIv) return row.tokenCiphertext;
  return decrypt(row.tokenCiphertext, row.tokenIv);
}

/**
 * URL of a gateway (server id or gateway uuid) only when it belongs to the
 * active organization; null otherwise. The JWT audience source (spec 045).
 */
export async function getGatewayUrlForOrg(serverId: string, orgId: string): Promise<string | null> {
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) return null;
  const [row] = await getCoreDb()
    .select({ url: gateway.url })
    .from(gateway)
    .where(and(eq(gateway.id, gatewayId), eq(gateway.orgId, orgId)))
    .limit(1);
  return row?.url ?? null;
}

/**
 * URL + decrypted token for one gateway row by id — the fleet-update
 * orchestrator's per-instance credential lookup (spec §3.2). Unlike the
 * user/org/system resolution chain, this addresses a SPECIFIC instance.
 * `token_iv=''` means the ciphertext IS the plaintext token (legacy row).
 */
export async function getGatewayCredentialsById(
  gatewayId: string,
): Promise<{ url: string; token: string } | null> {
  const [row] = await getCoreDb()
    .select({
      url: gateway.url,
      tokenCiphertext: gateway.tokenCiphertext,
      tokenIv: gateway.tokenIv,
    })
    .from(gateway)
    .where(eq(gateway.id, gatewayId))
    .limit(1);
  if (!row?.tokenCiphertext) return null;
  const token = row.tokenIv ? decrypt(row.tokenCiphertext, row.tokenIv) : row.tokenCiphertext;
  return { url: row.url, token };
}

/** Legacy message requests lack a target only on single-gateway organizations. */
export async function hasSingleOrgGateway(orgId: string): Promise<boolean> {
  const rows = await getCoreDb()
    .select({ id: gateway.id })
    .from(gateway)
    .where(eq(gateway.orgId, orgId))
    .limit(2);
  return rows.length === 1;
}

export class GatewayRowMissingError extends Error {
  constructor() {
    super('The named gateway no longer exists.');
  }
}

/** Resolve an explicit DEV row. PRD uses the legacy system credential path. */
export async function getDevGatewayCredentialsById(
  gatewayId: string,
): Promise<{ url: string; token: string } | null> {
  const [row] = await getCoreDb()
    .select({
      url: gateway.url,
      channel: channelExpr,
      tokenCiphertext: gateway.tokenCiphertext,
      tokenIv: gateway.tokenIv,
    })
    .from(gateway)
    .where(eq(gateway.id, gatewayId))
    .limit(1);
  if (!row) throw new GatewayRowMissingError();
  if (row.channel === 'prd') return null;
  if (row.channel !== 'dev') throw new Error('The named gateway has an unknown build channel.');
  if (!row.tokenCiphertext) throw new Error('Gateway credentials are unavailable.');
  const token = row.tokenIv ? decrypt(row.tokenCiphertext, row.tokenIv) : row.tokenCiphertext;
  return { url: row.url, token };
}

/**
 * Return the URL + decrypted token for a user's default (or first) linked gateway.
 * Called by gateway-rpc to resolve per-user credentials from Postgres.
 *
 * ⚠️ `limit(1)` with no ORDER BY let Postgres pick an ARBITRARY row for anyone
 * linked to more than one gateway — so consecutive requests from the same user
 * could resolve to DIFFERENT gateways, and any stale/unreachable one made
 * server-side RPCs fail intermittently while the browser (which uses the
 * explicitly selected host) worked fine. Ordering makes selection deterministic.
 *
 * This is the FALLBACK path — the acting org's channel lease (tried first in
 * gateway-rpc) is the real source of truth. It still has to be channel-aware:
 * `user_gateway` links every user to every row, and the dev rows are the
 * NEWEST, so plain newest-first handed the fallback a DEV gateway. `channel`
 * defaults to `'prd'`, and the order is total (channel → created_at → id) so
 * rows sharing a `created_at` cannot flip between requests.
 */
export async function getUserGatewayCredentials(
  profileId: string,
  orgId: string,
  channel: GatewayChannel = 'prd',
  includeIdentity = false,
): Promise<{ url: string; token: string; gatewayId?: string } | null> {
  const db = getCoreDb();
  const rows = await db
    .select({
      url: gateway.url,
      ...(includeIdentity ? { gatewayId: gateway.id } : {}),
      tokenCiphertext: gateway.tokenCiphertext,
      tokenIv: gateway.tokenIv,
    })
    .from(userGateway)
    .innerJoin(gateway, eq(userGateway.gatewayId, gateway.id))
    .where(and(eq(userGateway.profileId, profileId), eq(gateway.orgId, orgId)))
    .orderBy(channelFirst(channel), desc(gateway.createdAt), gateway.id)
    .limit(1);
  if (!rows.length) return null;
  const { url, tokenCiphertext, tokenIv } = rows[0];
  if (!tokenCiphertext) return null;
  // token_iv='' means the ciphertext IS the plaintext token (legacy unencrypted
  // row). Mirror getGatewayTokenByServerId/getSystemGatewayCredentials — without
  // this guard, decrypt() throws ERR_CRYPTO_INVALID_IV on a plaintext row and the
  // caller silently falls back to a stale Turso token ("gateway token mismatch").
  const token = tokenIv ? decrypt(tokenCiphertext, tokenIv) : tokenCiphertext;
  return { url, token, ...(includeIdentity ? { gatewayId: rows[0].gatewayId } : {}) };
}

/**
 * System-wide gateway credentials (no user context) from Supabase `gateway` —
 * the Supabase-native replacement for the Turso `getSystemGatewayCredentials`.
 * Picks the gateway whose `url` matches `preferredUrl`, else the first row that
 * actually carries a token. Used by the cache broadcaster + gateway-rpc system
 * fallback. `token_iv=''` means the ciphertext IS the plaintext token (legacy
 * unencrypted row).
 *
 * Only token-bearing rows are eligible: a tokenless row (e.g. a `local_dev`
 * entry) could otherwise win and return null, silently breaking the reminders
 * cron. The rows are ordered `prd → created_at → id`: unordered heap order let
 * an unattended cron pick the DEV gateway, and `created_at` ties are real (the
 * dev/prd rows for an org were inserted in one transaction).
 */
export async function getSystemGatewayCredentials(
  preferredUrl?: string,
  includeIdentity = false,
): Promise<{ url: string; token: string; gatewayId?: string } | null> {
  const rows = await getCoreDb()
    .select({
      url: gateway.url,
      ...(includeIdentity ? { gatewayId: gateway.id } : {}),
      tokenCiphertext: gateway.tokenCiphertext,
      tokenIv: gateway.tokenIv,
    })
    .from(gateway)
    .orderBy(channelFirst('prd'), gateway.createdAt, gateway.id);
  const tokened = rows.filter((r) => r.tokenCiphertext);
  if (!tokened.length) return null;
  const row = (preferredUrl && tokened.find((r) => r.url === preferredUrl)) || tokened[0];
  const token = row.tokenIv ? decrypt(row.tokenCiphertext, row.tokenIv) : row.tokenCiphertext;
  return { url: row.url, token, ...(includeIdentity ? { gatewayId: row.gatewayId } : {}) };
}

/**
 * Per-org gateway credentials used to live here as
 * `getOrgAssignedGatewayCredentials(orgId)` — a channel-BLIND `order by
 * created_at` + "first row with a token". Once every switchable org had both a
 * dev and a prd row it became a coin flip: PINONITE's two rows were inserted in
 * the same transaction, so their `created_at` tie let a server-side RPC resolve
 * to the protopi DEV gateway while the browser sat on netcup PRD — the same
 * client/server split that caused the all-day intermittency.
 *
 * It is deleted, not patched. `(org, channel)` has exactly ONE authority now:
 * `resolveOrgChannelCredentials` in `gateway-lease.service.ts` (spec §D4).
 *
 * (This file cannot import the lease service — the lease service imports
 * `listChannelCandidates` from here.)
 */

/**
 * True if the profile is linked (via `user_gateway`) to the gateway behind the
 * given server id (legacy Turso id or gateway uuid). The Supabase-native
 * replacement for the Turso `user_servers` access check on `/api/servers/[id]/*`.
 * Returns false for a null profile or an unbridged server id.
 */
export async function userHasGatewayAccess(
  profileId: string | null,
  serverId: string,
): Promise<boolean> {
  if (!profileId) return false;
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) return false;
  const [row] = await getCoreDb()
    .select({ profileId: userGateway.profileId })
    .from(userGateway)
    .where(and(eq(userGateway.profileId, profileId), eq(userGateway.gatewayId, gatewayId)))
    .limit(1);
  return !!row;
}

/**
 * Give `orgId` its own prd assignment row, so the org-scoped host list
 * (`listGatewayHostsForUser`) and the channel lease have something to resolve.
 * A row is an ASSIGNMENT, not ownership: it copies url, sealed token and
 * auth_mode from the shared pool row (the oldest token-bearing prd row of
 * another org, i.e. netcup-prd), exactly as PINONITE and BP got theirs
 * (supabase/scripts/2026-07-19-gateway-channel-repoint.sql step 3). The token
 * is copied sealed; it is never decrypted here.
 *
 * Idempotent: an org that already has a prd row is left alone, and the
 * `gateway_uniq_url_org_channel` index turns a concurrent duplicate into a
 * no-op. Returns the org's prd row id, or null when no shared row exists.
 */
export async function ensureOrgPrdGateway(orgId: string): Promise<string | null> {
  const db = getCoreDb();
  await db.execute(sql`
    insert into public.gateway (org_id, name, url, token_ciphertext, token_iv, auth_mode)
    select ${orgId}::uuid, g.name, g.url, g.token_ciphertext, g.token_iv, g.auth_mode
      from public.gateway g
     where g.token_ciphertext <> ''
       and coalesce(to_jsonb(g) ->> 'channel', 'prd') = 'prd'
       and g.org_id is distinct from ${orgId}::uuid
       and not exists (
         select 1 from public.gateway o
          where o.org_id = ${orgId}::uuid
            and coalesce(to_jsonb(o) ->> 'channel', 'prd') = 'prd')
     order by g.created_at, g.id
     limit 1
    on conflict do nothing`);
  const [row] = await db
    .select({ id: gateway.id })
    .from(gateway)
    .where(and(eq(gateway.orgId, orgId), sql`${channelExpr} = 'prd'`))
    .orderBy(gateway.createdAt, gateway.id)
    .limit(1);
  return row?.id ?? null;
}

/**
 * Link `profileId` to `orgId`'s gateway (prd first), as their default only
 * when they have no default yet — a user who already has one elsewhere keeps
 * it, the same shape as the BP and PINONITE owner rows.
 *
 * Never falls back to another org's row: `listGatewayHostsForUser` filters by
 * the active org, so such a link can never connect ("No server connected").
 * An org without a gateway row gets no link; `ensureOrgPrdGateway` creates one.
 *
 * Idempotent: the (profile, gateway) primary key makes a repeat a no-op.
 */
export async function ensureDefaultGatewayForUser(profileId: string, orgId: string): Promise<void> {
  if (!profileId || !orgId) return;
  const db = getCoreDb();

  const [assigned] = await db
    .select({ id: gateway.id })
    .from(gateway)
    .where(eq(gateway.orgId, orgId))
    .orderBy(channelFirst('prd'), gateway.createdAt, gateway.id)
    .limit(1);
  if (!assigned) return;

  const [hasDefault] = await db
    .select({ gatewayId: userGateway.gatewayId })
    .from(userGateway)
    .where(and(eq(userGateway.profileId, profileId), eq(userGateway.isDefault, true)))
    .limit(1);
  await db
    .insert(userGateway)
    .values({ profileId, gatewayId: assigned.id, isDefault: !hasDefault })
    .onConflictDoNothing();
}

/**
 * Owner rule (2026-09-17): "all org members should have access to the gw...
 * always." `user_gateway` stays the materialized access table every check
 * reads (credentials, /api/servers/[id]/*, builder access, core-ctx), so
 * membership is made to IMPLY a link: link the caller to every gateway of
 * their active org. Idempotent; returns true when the org has any gateway.
 * Only /onboarding wrote these rows before, so join-link, approved and
 * admin-created members saw "No server connected".
 */
export async function linkOrgGatewaysToUser(profileId: string, orgId: string): Promise<boolean> {
  const db = getCoreDb();
  const rows = await db.select({ id: gateway.id }).from(gateway).where(eq(gateway.orgId, orgId));
  if (!rows.length) return false;
  await db
    .insert(userGateway)
    .values(rows.map((r) => ({ profileId, gatewayId: r.id, isDefault: false })))
    .onConflictDoNothing();
  return true;
}

export async function linkGatewayToUser(profileId: string, gatewayId: string): Promise<void> {
  const db = getCoreDb();
  await db
    .insert(userGateway)
    .values({ profileId, gatewayId, isDefault: false })
    .onConflictDoNothing();
}

export async function unlinkGatewayFromUser(profileId: string, gatewayId: string): Promise<void> {
  await getCoreDb()
    .delete(userGateway)
    .where(and(eq(userGateway.profileId, profileId), eq(userGateway.gatewayId, gatewayId)));
}
