import { rejectSimulatedDelegation } from '$server/auth/effective-authority';
import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { SignJWT, importJWK, exportJWK, generateKeyPair, type JWK } from 'jose';
import { servers, userAgents } from '@minion-stack/db/schema';
import { sealSecret, openSecret } from '@minion-stack/db/pg';
import { env } from '$env/dynamic/private';
import type { TenantContext } from './base';
import {
  canAuditOrganizationChats,
  loadCanonicalMembershipRole,
  loadCanonicalProfile,
} from './canonical-directory.service';
import {
  insertGatewaySigningKey,
  listActiveGatewaySigningKeys,
  listGatewayPublicJwks,
} from './gateway-signing-key.repository';

export class GatewayJwtAccessDenied extends Error {}

/** Claims included in the gateway JWT payload. */
export interface GatewayJwtClaims {
  userId: string;
  role: 'admin' | 'user';
  agentIds: string[];
  orgId: string | null;
  /** A read-only capability. It is never an operator scope. */
  chatAudit?: true;
  /** A stored, gateway-bound personal assistant, distinct from general assignments. */
  personalChatAgentId?: string;
  /** Spec 043 plan claims; only `/api/gateway/jwt` with ENTITLEMENTS_ENFORCED on adds them. */
  plan?: string;
  features?: string[];
}

/** Audience every gateway accepts alongside its shared token, until rotation (spec 045 I2). */
const LEGACY_AUDIENCE = 'openclaw-gateway';
/** Lifetime of a per-gateway JWT (spec 045 I3: removal cuts access within 15 minutes). */
const GATEWAY_JWT_EXPIRY_SECONDS = 900;
// The pre-A3 browser never refreshes on the socket and may hold a prefetched JWT
// across a gateway outage, so the audience-less path keeps its old hour.
// TODO(handoff): drop with the legacy audience in spec 045 A4 (tasks T054).
const LEGACY_JWT_EXPIRY_SECONDS = 3600;
const ALG = 'EdDSA';

/**
 * `gw:<host[:port]>` of a gateway row's URL: lower-cased host, explicit
 * non-default port kept, scheme and path dropped (spec 045 §3.1). WHATWG URL
 * already lower-cases the host and omits the default port of ws/wss/http/https.
 */
export function gatewayAudience(url: string): string {
  const parsed = new URL(url);
  if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol) || !parsed.host) {
    throw new Error('Gateway URL must be ws, wss, http or https with a host');
  }
  return `gw:${parsed.host}`;
}

/**
 * Stable issuer for the gateway JWT. Must match the gateway's configured
 * `oidcIssuers` entry AND the origin from which `/.well-known/openid-configuration`
 * is fetched. Kept as `BETTER_AUTH_URL` (unchanged) so the gateway keeps
 * validating across the Better Auth removal; override via `GATEWAY_JWT_ISSUER`.
 */
export function gatewayJwtIssuer(): string {
  return env.GATEWAY_JWT_ISSUER ?? env.BETTER_AUTH_URL ?? 'http://localhost:5173';
}

interface SigningKey {
  kid: string;
  alg: string;
  privateKey: Awaited<ReturnType<typeof importJWK>>;
  publicJwk: JWK;
}

/**
 * Load the active standalone signing key, generating + persisting one on first
 * use. The private JWK is sealed with `ENCRYPTION_KEY` (NOT `BETTER_AUTH_SECRET`).
 *
 * Concurrency: a cold-start race before any key exists may insert more than one
 * row — harmless, because `/.well-known/jwks.json` serves *all* public keys, so a
 * token signed with any of them validates. After the first key persists, every
 * caller finds + reuses it.
 */
async function loadActiveSigningKey(): Promise<SigningKey> {
  const rows = await listActiveGatewaySigningKeys();

  // Iterate newest-first and return the first key this environment can actually
  // open. `ENCRYPTION_KEY` differs between dev and prod, so a row sealed by the
  // other environment (e.g. a dev box pointed at prod Supabase) won't decrypt —
  // skip it rather than throw, and fall back to minting a fresh valid key. JWKS
  // serves every public key, so tokens signed with the fresh key still validate.
  for (const row of rows) {
    try {
      const privJwk = JSON.parse(openSecret(row.private_ciphertext, row.private_iv)) as JWK;
      const privateKey = await importJWK(privJwk, row.alg);
      return { kid: row.kid, alg: row.alg, privateKey, publicJwk: row.public_jwk };
    } catch {
      /* sealed by a different ENCRYPTION_KEY — try the next active key */
    }
  }
  return createSigningKey();
}

async function createSigningKey(): Promise<SigningKey> {
  const { publicKey, privateKey } = await generateKeyPair(ALG, { extractable: true });
  const publicJwk = (await exportJWK(publicKey)) as JWK;
  const privateJwk = (await exportJWK(privateKey)) as JWK;
  const kid = crypto.randomUUID().replace(/-/g, '');
  publicJwk.kid = kid;
  publicJwk.alg = ALG;
  publicJwk.use = 'sig';

  const sealed = sealSecret(JSON.stringify(privateJwk));
  await insertGatewaySigningKey({
    kid,
    alg: ALG,
    public_jwk: publicJwk,
    private_ciphertext: sealed.ciphertext,
    private_iv: sealed.iv,
  });

  const imported = await importJWK(privateJwk, ALG);
  return { kid, alg: ALG, privateKey: imported, publicJwk };
}

/**
 * Public JWKS set for the gateway to validate against. Returns every standalone
 * signing key (newest first). During the Better Auth removal it also includes
 * the legacy Better Auth public keys (best-effort, no decryption needed for
 * public keys) so tokens minted by the old path still validate during the
 * overlap. The legacy inclusion is dropped in S7.
 */
export async function getJwksPublicKeys(): Promise<JWK[]> {
  const keys: JWK[] = [];
  for (const row of await listGatewayPublicJwks()) keys.push(row.public_jwk);

  // Legacy Better Auth public keys — overlap-only, removed in S7.
  if (env.GATEWAY_JWT_INCLUDE_LEGACY_JWKS !== 'false') {
    try {
      const { jwks } = await import('@minion-stack/db/schema');
      const { getDb } = await import('$server/db/client');
      const rows = await getDb().select({ id: jwks.id, publicKey: jwks.publicKey }).from(jwks);
      for (const r of rows) {
        try {
          const jwk = JSON.parse(r.publicKey) as JWK;
          jwk.kid ??= r.id;
          jwk.alg ??= ALG;
          jwk.use ??= 'sig';
          keys.push(jwk);
        } catch {
          /* skip malformed legacy key */
        }
      }
    } catch {
      /* Turso jwks unavailable — fine, standalone keys suffice */
    }
  }
  return keys;
}

/**
 * Issue a gateway JWT with custom claims for the specified user.
 *
 * Signs with a standalone EdDSA keypair (persisted in `gateway_signing_keys`,
 * sealed with `ENCRYPTION_KEY`). The issuer is kept stable so the gateway's
 * `oidcIssuers` keeps validating after Better Auth is removed. `audience`
 * (from `gatewayAudience`) binds the JWT to one gateway and shortens it to
 * 15 minutes; without it the JWT carries the legacy audience and hour.
 */
export async function issueGatewayJwt(
  ctx: TenantContext,
  userId: string,
  opts: {
    audience?: string;
    gatewayId?: string;
    entitlements?: { plan: string; features: string[] };
  } = {},
): Promise<{ token: string; expiresAt: number }> {
  rejectSimulatedDelegation();
  // 1. Role from canonical Postgres. Do not route authentication through
  // PostgREST: a REST-gateway restart previously turned this valid profile
  // into a misleading "User not found" 500 while direct Postgres was healthy.
  // Identity enrichment is cached elsewhere, but a new credential must never
  // resurrect access removed from the canonical organization membership.
  const orgRole = ctx.tenantId ? await loadCanonicalMembershipRole(userId, ctx.tenantId) : null;
  if (!orgRole) {
    throw new GatewayJwtAccessDenied('Active organization membership required');
  }
  const profile = await loadCanonicalProfile(userId);
  if (!profile) {
    throw new Error(`User not found: ${userId}`);
  }
  // Gateway admin is a master key: only platform admins get it. Org owners and
  // admins get `user` (read+write) like everyone else (spec 045 I4).
  const role: GatewayJwtClaims['role'] = profile.role === 'admin' ? 'admin' : 'user';

  // 2. Agent IDs assigned to this user across the tenant.
  const agentRows = await ctx.db
    .select({ agentId: userAgents.agentId })
    .from(userAgents)
    .innerJoin(servers, eq(userAgents.serverId, servers.id))
    .where(and(eq(userAgents.userId, userId), eq(servers.tenantId, ctx.tenantId)));
  const agentIds = [...new Set(agentRows.map((r) => r.agentId))];

  const chatCredential = Boolean(opts.gatewayId && opts.audience?.startsWith('gw:'));
  let personalChatAgentId: string | undefined;
  if (chatCredential) {
    try {
      const { getBoundPersonalAssistant } = await import('./personal-agent.service');
      const assistant = await getBoundPersonalAssistant(userId, ctx.tenantId, opts.gatewayId);
      if (assistant && gatewayAudience(assistant.gatewayUrl) === opts.audience) {
        personalChatAgentId = assistant.agentId.toLowerCase();
        if (!agentIds.some((id) => id.toLowerCase() === personalChatAgentId)) {
          agentIds.push(personalChatAgentId);
        }
      }
    } catch {
      console.warn('Gateway JWT personal chat binding unavailable');
    }
  }

  // 3. Sign with the standalone key.
  const { privateKey, kid } = await loadActiveSigningKey();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const ttl = opts.audience ? GATEWAY_JWT_EXPIRY_SECONDS : LEGACY_JWT_EXPIRY_SECONDS;
  const expiresAt = (nowSeconds + ttl) * 1000; // ms for the client

  const claims: GatewayJwtClaims = {
    userId,
    role,
    agentIds,
    orgId: ctx.tenantId,
    ...(personalChatAgentId && { personalChatAgentId }),
    ...(chatCredential &&
      role === 'user' &&
      canAuditOrganizationChats(orgRole) && {
        chatAudit: true as const,
      }),
    ...(opts.entitlements && {
      plan: opts.entitlements.plan,
      features: opts.entitlements.features,
    }),
  };

  const token = await new SignJWT({ ...claims })
    .setProtectedHeader({ alg: ALG, kid })
    .setSubject(userId)
    // Each issuance is individually revocable, including simultaneous sessions.
    .setJti(randomUUID())
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + ttl)
    .setIssuer(gatewayJwtIssuer())
    .setAudience(opts.audience ?? LEGACY_AUDIENCE)
    .sign(privateKey);

  return { token, expiresAt };
}
