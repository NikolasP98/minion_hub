import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { checkRateLimit } from '$server/auth/rate-limit';
import { accountCustodyRoutesEnabled } from '$server/services/account-custody-switch';
import { guarded } from '$server/services/guarded-query';

/**
 * Gateway → hub: account custody (meta specs/204-gateway-replica-parity, slice 3 step 3.1).
 *
 * One task instance holds each provider account at a time, under a generation. The SQL
 * functions in migration 20261216120000_account_custody do every compare-and-set; this
 * route only authenticates the caller and passes the verified org, gateway and release
 * channel. Auth = the gateway server token + x-minion-server-id, as for /whatsapp/claim.
 *
 *   { action: 'acquire', plugin, accountId, providerClaim, expectedGeneration, holder }
 *     → { outcome: 'acquired' | 'held' | 'observe' | 'stale_generation' | 'claim_conflict' | 'not_owned' | 'invalid', generation }
 *   { action: 'renew', plugin, accountId, generation, holder } → { outcome: 'renewed' | 'refused' }
 *   { action: 'release', plugin, accountId, generation, holder, final? } → { outcome: 'released' | 'refused' }
 *     (WhatsApp: `final.credential` is required, review R2-m4)
 *   { action: 'drain', plugin, accountId, generation, holder } → { outcome: 'draining' | 'refused' }
 *   { action: 'place', holder, ready, draining } → { offers: [{ plugin, accountId, providerClaim, generation }] }
 *     (step 3.3; offers nothing until the update controller records a target release)
 *
 * `holder` = { node, task, container, nonce, release?, address? }: Swarm node, task and
 * container IDs plus the task's per-boot nonce.
 */
const TTL_SECONDS = 30;
const PLUGINS = new Set(['whatsapp', 'telegram']);
const HOLDER_KEYS = ['node', 'task', 'container', 'nonce', 'release', 'address'] as const;

type Holder = Partial<Record<(typeof HOLDER_KEYS)[number], string>>;

function parseHolder(value: unknown): Holder | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const holder: Holder = {};
  for (const key of HOLDER_KEYS) {
    const v = (value as Record<string, unknown>)[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !v || v.length > 200) return null;
    holder[key] = v;
  }
  return holder.node && holder.task && holder.container && holder.nonce ? holder : null;
}

const generationOf = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function parseFinal(value: unknown): Record<string, number> {
  const final: Record<string, number> = {};
  if (!value || typeof value !== 'object') return final;
  for (const key of ['credential', 'operation', 'ledger']) {
    const v = generationOf((value as Record<string, unknown>)[key]);
    if (v !== null) final[key] = v;
  }
  return final;
}

// Review R2-m1: every query of this route carries the holder tuple; a driver error must not
// reach handleError with it.
export const POST: RequestHandler = (event) => guarded('custody', () => handle(event));

async function handle({ locals, request }: Parameters<RequestHandler>[0]): Promise<Response> {
  if (!accountCustodyRoutesEnabled()) throw error(404, 'Not found');
  const serverId = locals.serverId;
  const orgId = locals.tenantCtx?.tenantId;
  if (!serverId || !orgId) throw error(401, 'Unauthorized');

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = body?.action;
  const plugin = typeof body?.plugin === 'string' ? body.plugin : '';
  const accountId = typeof body?.accountId === 'string' ? body.accountId.trim() : '';
  const holder = parseHolder(body?.holder);
  const isPlace = action === 'place';
  if (
    !holder ||
    (!isPlace &&
      ((action !== 'acquire' && action !== 'renew' && action !== 'release' && action !== 'drain') ||
        !PLUGINS.has(plugin) ||
        !accountId ||
        accountId.length > 200))
  ) {
    throw error(400, 'action, plugin, accountId and holder are required');
  }
  // Renewal every 10 s per account plus restarts; the limit only stops a runaway caller.
  if (!checkRateLimit(`custody:${serverId}`, 600, 60_000)) throw error(429, 'Too many requests');

  const db = getCoreDb();
  const gateways = await db.execute<{ id: string; org_id: string | null; channel: string }>(sql`
    select id, org_id, channel from gateway
    where legacy_server_id = ${serverId} or id::text = ${serverId} limit 2
  `);
  // TODO(handoff): a pool replica serves many orgs; resolve the org through the Spec 204
  // step 2.2 logical binding and give each task boot its own Spec 200 machine credential
  // instead of the shared server token. See meta
  // proposals/2026-12-15-spec204-slice3-custody-open-items.md.
  if (gateways.length !== 1 || gateways[0].org_id !== orgId) throw error(401, 'Unauthorized');
  const gatewayId = gateways[0].id;
  const environment = gateways[0].channel === 'dev' ? 'dev' : 'prd';
  const holderJson = JSON.stringify(holder);

  if (isPlace) {
    const offers = await db.execute<{
      plugin: string;
      account_id: string;
      provider_claim: string;
      generation: string | number;
    }>(sql`
      select plugin, account_id, provider_claim, generation from account_custody_place(
        ${orgId}::uuid, ${environment}, ${holderJson}::text::jsonb,
        ${body?.ready === true}::boolean, ${body?.draining !== false}::boolean)
    `);
    return json({
      offers: offers.map((o) => ({
        plugin: o.plugin,
        accountId: o.account_id,
        providerClaim: o.provider_claim,
        generation: Number(o.generation),
      })),
    });
  }

  if (action === 'acquire') {
    const claim = typeof body?.providerClaim === 'string' ? body.providerClaim : '';
    const expected = generationOf(body?.expectedGeneration);
    if (!/^[0-9]{3,20}$/.test(claim) || expected === null) {
      throw error(400, 'providerClaim and expectedGeneration are required');
    }
    // Custody exists only for an account the caller's org already owns in the Hub: a
    // WhatsApp number on one of its channel rows, or its Telegram channel row. Without this
    // an authenticated gateway could create a custody row for another org's number and so
    // block that org's claims.
    const owned = await db.execute<{ owned: boolean }>(
      plugin === 'whatsapp'
        ? sql`select exists (
            select 1 from channels where type = 'whatsapp' and tenant_id = ${orgId}::uuid
              and regexp_replace(account_id, '[^0-9]', '', 'g') = ${claim}
          ) and not exists (
            select 1 from channels where type = 'whatsapp' and tenant_id <> ${orgId}::uuid
              and regexp_replace(account_id, '[^0-9]', '', 'g') = ${claim}
          ) as owned`
        : sql`select exists (
            select 1 from channels where type = 'telegram' and tenant_id = ${orgId}::uuid
              and account_id = ${accountId}
          ) as owned`,
    );
    if (owned[0]?.owned !== true) {
      return json({ outcome: 'not_owned', generation: null, ttlSeconds: TTL_SECONDS });
    }
    // Spec item 4: once the update controller records a target release, only a replica on
    // that release may acquire (checked inside the acquire transaction). Holders on an
    // older release keep renewing until they drain.
    const rows = await db.execute<{ outcome: string; generation: string | number | null }>(sql`
      select outcome, generation from account_custody_acquire_on_target(
        ${orgId}::uuid, ${plugin}, ${accountId}, ${environment}, ${claim}, ${gatewayId}::uuid,
        ${holderJson}::text::jsonb, ${expected}::bigint, ${TTL_SECONDS}::int)
    `);
    const row = rows[0];
    return json({
      outcome: row?.outcome ?? 'invalid',
      generation: row?.generation == null ? null : Number(row.generation),
      ttlSeconds: TTL_SECONDS,
    });
  }

  const generation = generationOf(body?.generation);
  if (generation === null) throw error(400, 'generation is required');
  if (action === 'renew') {
    const rows = await db.execute<{ outcome: string }>(sql`
      select outcome from account_custody_renew(
        ${orgId}::uuid, ${plugin}, ${accountId}, ${environment}, ${holderJson}::text::jsonb,
        ${generation}::bigint, ${TTL_SECONDS}::int)
    `);
    return json({ outcome: rows[0]?.outcome ?? 'refused', ttlSeconds: TTL_SECONDS });
  }
  if (action === 'drain') {
    const rows = await db.execute<{ outcome: string }>(sql`
      select outcome from account_custody_drain(
        ${orgId}::uuid, ${plugin}, ${accountId}, ${environment}, ${holderJson}::text::jsonb,
        ${generation}::bigint)
    `);
    return json({ outcome: rows[0]?.outcome ?? 'refused' });
  }
  const final = parseFinal(body?.final);
  // Review R2-m4: a WhatsApp successor restores up to the released holder's final credential
  // sequence, so a release must state it. Refused here, before any write (no migration).
  if (plugin === 'whatsapp' && final.credential === undefined) {
    throw error(400, 'final.credential is required to release a WhatsApp account');
  }
  const rows = await db.execute<{ outcome: string }>(sql`
    select outcome from account_custody_release(
      ${orgId}::uuid, ${plugin}, ${accountId}, ${environment}, ${holderJson}::text::jsonb,
      ${generation}::bigint, ${JSON.stringify(final)}::text::jsonb)
  `);
  return json({ outcome: rows[0]?.outcome ?? 'refused' });
}
