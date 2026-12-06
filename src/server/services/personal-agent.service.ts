import { eq, and, inArray, lt, sql } from 'drizzle-orm';
import { error as httpError } from '@sveltejs/kit';
import { gateway, personalAgents, profiles } from '@minion-stack/db/pg';
import { newId } from '$server/db/utils';
import { getDb } from '$server/db/client';
import { getCoreDb } from '$server/db/pg-client';
import { assignAgentToUser } from './user-agents.service';
import { resolveGatewayId, resolveServerId } from '$server/services/gateway.pg.service';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { LoadCtx } from './types';

// ── Types ────────────────────────────────────────────────────────────────────

export type ProvisioningStatus = 'pending' | 'provisioning' | 'active' | 'error';
export type PersonalityPreset = 'professional' | 'casual' | 'creative' | 'technical';

/**
 * Public (reshaped) personal-agent shape. pg keys on `profile_id` (profiles.id)
 * + `gateway_id` and stores timestamps as Date, but this service keeps the
 * Turso-era shape — `userId` (echoed: the legacy id the caller passed),
 * `serverId` (reverse-resolved), epoch-number timestamps — so the provisioner
 * (which does `lastRetryAt + backoff`) and the frontend are unaffected.
 */
export interface PersonalAgentRow {
  id: string;
  userId: string;
  agentId: string;
  serverId: string | null;
  displayName: string;
  conversationName: string | null;
  avatarUrl: string | null;
  personalityPreset: PersonalityPreset | null;
  personalityText: string | null;
  personalityConfigured: boolean;
  provisioningStatus: ProvisioningStatus;
  provisioningError: string | null;
  lastRetryAt: number | null;
  retryCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface PersonalAgentUpdate {
  avatarUrl: string | null;
}

type PgRow = typeof personalAgents.$inferSelect;

async function reshape(row: PgRow, userId: string): Promise<PersonalAgentRow> {
  return {
    id: row.id,
    userId,
    agentId: row.agentId,
    serverId: row.gatewayId ? await resolveServerId(row.gatewayId) : null,
    displayName: row.displayName,
    conversationName: row.conversationName,
    avatarUrl: row.avatarUrl,
    personalityPreset: row.personalityPreset,
    personalityText: row.personalityText,
    personalityConfigured: row.personalityConfigured,
    provisioningStatus: row.provisioningStatus,
    provisioningError: row.provisioningError,
    lastRetryAt: row.lastRetryAt ? row.lastRetryAt.getTime() : null,
    retryCount: row.retryCount,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

export function derivePersonalAgentId(userId: string): string {
  return `personal-${userId}`;
}

/**
 * Resolve the Supabase `profiles.id` (uuid) for a caller's `userId`. Post-GoTrue
 * cutover the principal id IS the profile uuid (auth.users.id == profiles.id), so
 * a direct match is the only path — the legacy_user_id bridge was dropped in S7.
 */
async function resolveProfileId(
  ctx: CoreCtx,
  userId: string,
  supabaseId?: string,
): Promise<string | null> {
  // Post-GoTrue the Supabase profile uuid IS profiles.id, so when the caller
  // already has it (the (app) layout reads user.supabaseId) we skip the lookup
  // round-trip entirely.
  if (supabaseId) return supabaseId;
  const [row] = await ctx.db
    .select({ id: profiles.id })
    .from(profiles)
    .where(sql`${profiles.id}::text = ${userId}`)
    .limit(1);
  return row?.id ?? null;
}

// ── Service Functions ────────────────────────────────────────────────────────

export async function provisionPersonalAgent(
  ctx: CoreCtx,
  params: { userId: string; email: string; serverId: string },
): Promise<PersonalAgentRow> {
  const agentId = derivePersonalAgentId(params.userId);

  const profileId = await resolveProfileId(ctx, params.userId);
  if (!profileId) {
    throw new Error(`No profile found for user ${params.userId} — cannot provision personal agent`);
  }

  const gatewayId = params.serverId ? await resolveGatewayId(params.serverId) : null;

  // Insert with onConflictDoNothing for idempotency (profile_id is unique).
  await ctx.db
    .insert(personalAgents)
    .values({
      id: newId(),
      profileId,
      agentId,
      gatewayId,
      displayName: '',
      personalityConfigured: false,
      provisioningStatus: 'pending',
      retryCount: 0,
    })
    .onConflictDoNothing();

  const [existing] = await ctx.db
    .select()
    .from(personalAgents)
    .where(eq(personalAgents.profileId, profileId))
    .limit(1);
  if (!existing) throw new Error('Personal agent could not be provisioned');

  // A legacy agent id may differ from the current profile UUID. Keep its identity.
  await ctx.db
    .update(profiles)
    .set({ personalAgentId: existing.agentId })
    .where(eq(profiles.id, profileId));

  // Historical migration-only compatibility link; hosted provisioning uses a NULL
  // binding until the shared runtime verification commits its canonical gateway.
  if (params.serverId) {
    await assignAgentToUser(
      { db: getDb(), tenantId: ctx.tenantId },
      params.userId,
      existing.agentId,
      params.serverId,
    );
  }

  return reshape(existing, params.userId);
}

export async function getPersonalAgent(
  ctx: CoreCtx,
  userId: string,
  supabaseId?: string,
): Promise<PersonalAgentRow | null> {
  // Key by profile_id (resolved from legacy id OR supabase uuid) rather than the
  // legacy-derived agent_id, so this is identity-format-agnostic and survives the
  // legacy→uuid bridge flip. Behavior-preserving: profile_id of the row whose
  // agent_id is `personal-<legacyId>` is the same profile.
  const profileId = await resolveProfileId(ctx, userId, supabaseId);
  if (!profileId) return null;
  const rows = await ctx.db
    .select()
    .from(personalAgents)
    .where(eq(personalAgents.profileId, profileId))
    .limit(1);

  return rows[0] ? reshape(rows[0], userId) : null;
}

/**
 * The stored agent id of this profile's personal assistant, or null. Never derive
 * it as `personal-<userId>`: legacy rows keep a different id (spec 117 A7).
 */
export async function getBoundPersonalAssistant(
  profileId: string,
  orgId: string,
  serverId?: string,
): Promise<{ agentId: string; gatewayUrl: string; gatewayId: string } | null> {
  const gatewayId = serverId ? await resolveGatewayId(serverId) : null;
  if (serverId && !gatewayId) return null;
  const [row] = await getCoreDb()
    .select({ agentId: personalAgents.agentId, gatewayUrl: gateway.url, gatewayId: gateway.id })
    .from(personalAgents)
    .innerJoin(gateway, eq(gateway.id, personalAgents.gatewayId))
    .where(
      and(
        eq(personalAgents.profileId, profileId),
        eq(personalAgents.provisioningStatus, 'active'),
        eq(gateway.orgId, orgId),
        gatewayId ? eq(gateway.id, gatewayId) : undefined,
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function updatePersonalAgent(
  ctx: CoreCtx,
  userId: string,
  updates: Partial<PersonalAgentUpdate>,
): Promise<void> {
  const profileId = await resolveProfileId(ctx, userId);
  if (!profileId) return;
  await ctx.db
    .update(personalAgents)
    .set({ ...updates, updatedAt: new Date() })
    .where(eq(personalAgents.profileId, profileId));
}

export async function updateProvisioningStatus(
  ctx: CoreCtx,
  userId: string,
  status: ProvisioningStatus,
  error?: string,
): Promise<void> {
  const setData: Record<string, unknown> = {
    provisioningStatus: status,
    updatedAt: new Date(),
  };

  if (status === 'error') {
    setData.provisioningError = error ?? null;
    setData.lastRetryAt = new Date();
    setData.retryCount = sql`${personalAgents.retryCount} + 1`;
  }

  if (status === 'active') {
    setData.provisioningError = null;
  }

  const profileId = await resolveProfileId(ctx, userId);
  if (!profileId) return;
  await ctx.db.update(personalAgents).set(setData).where(eq(personalAgents.profileId, profileId));
}

export async function ensurePersonalAgentOnLogin(
  ctx: CoreCtx,
  params: { userId: string; email: string; serverId: string },
): Promise<PersonalAgentRow> {
  const existing = await getPersonalAgent(ctx, params.userId);
  if (existing) return existing;
  return provisionPersonalAgent(ctx, params);
}

export async function listPendingAgents(
  ctx: CoreCtx,
  maxRetries: number = 5,
): Promise<PersonalAgentRow[]> {
  // Post-GoTrue: the echoed `userId` IS the profile uuid (no legacy_user_id join).
  const rows = await ctx.db
    .select()
    .from(personalAgents)
    .where(
      and(
        inArray(personalAgents.provisioningStatus, ['pending', 'error']),
        lt(personalAgents.retryCount, maxRetries),
      ),
    );
  // Pre-resolve distinct gateways once so the per-row reshape hits the
  // resolveServerId cache instead of a query per row (was N+1).
  await Promise.all(
    [...new Set(rows.map((r) => r.gatewayId).filter((g): g is string => !!g))].map(resolveServerId),
  );
  return Promise.all(rows.map((r) => reshape(r, r.profileId)));
}

export async function deletePersonalAgent(ctx: CoreCtx, userId: string): Promise<void> {
  const profileId = await resolveProfileId(ctx, userId);
  if (!profileId) return;
  await ctx.db.delete(personalAgents).where(eq(personalAgents.profileId, profileId));
}

/**
 * List personal agents of users in the org, labeled by username. pg join of
 * personal_agents ⋈ profiles (replaces the Turso `personalAgents ⋈ user` join).
 * Label = displayName ?? email.
 */
export async function listOrgPersonalAgents(
  ctx: CoreCtx,
): Promise<Array<{ agentId: string; userName: string }>> {
  return ctx.db
    .select({
      agentId: personalAgents.agentId,
      userName: sql<string>`coalesce(${profiles.displayName}, ${profiles.email})`,
    })
    .from(personalAgents)
    .innerJoin(profiles, eq(profiles.id, personalAgents.profileId))
    .orderBy(profiles.createdAt);
}

// ── Load helper (callable from +server.ts AND +layout.server.ts) ────────────

export interface PersonalAgentLoadResult {
  agent: PersonalAgentRow | null;
}

/**
 * Load the authenticated user's personal agent row, shaped exactly like
 * `GET /api/personal-agent` (`{ agent }`).
 *
 * Resolves the core (Supabase) tenant context internally, matching the endpoint
 * behavior. Throws 401 if no tenant has been seeded yet. `getCoreCtx` is
 * imported dynamically to keep the top-level import surface unchanged for the
 * existing unit tests.
 */
export async function loadPersonalAgentForUser(
  locals: LoadCtx,
  userId: string,
  supabaseId?: string,
): Promise<PersonalAgentLoadResult> {
  const { getCoreCtx } = await import('$server/auth/core-ctx');
  const ctx = await getCoreCtx(locals as App.Locals);
  if (!ctx) throw httpError(401, 'Authentication required');
  const agent = await getPersonalAgent(ctx, userId, supabaseId);
  return { agent };
}
