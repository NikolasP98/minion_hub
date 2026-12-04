import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { checkRateLimit } from '$server/auth/rate-limit';
import { normalizeChannelUserId } from '$server/identity/channel-claim.service';

/**
 * Gateway → hub: may this gateway account run this WhatsApp number? (meta proposal
 * 2026-12-02-whatsapp-stop-unrequested-relinks, slice S1.)
 *
 * One claim per number (`whatsapp_number_claims.number` is the primary key), so two
 * gateways — or two accounts in one gateway — can never both hold it. The gateway
 * claims at pairing and at account start, and releases when the hub removes the
 * account. Auth = the gateway server token + x-minion-server-id, as for /member.
 *
 *   { action: 'claim', number, accountId, fromAccountId? } → { claimed: true } | { claimed: false, holder }
 *   { action: 'release', number, accountId } → { released: boolean }
 *
 * `fromAccountId` is the slot a pairing scanned into before it is renamed to the phone
 * number: a claim that slot holds in this same gateway moves to the new id.
 */
export const POST: RequestHandler = async ({ locals, request }) => {
  const serverId = locals.serverId;
  const orgId = locals.tenantCtx?.tenantId;
  if (!serverId || !orgId) throw error(401, 'Unauthorized');

  const body = (await request.json().catch(() => null)) as {
    action?: unknown;
    number?: unknown;
    accountId?: unknown;
    fromAccountId?: unknown;
  } | null;
  const action = body?.action === 'release' ? 'release' : body?.action === 'claim' ? 'claim' : '';
  const accountId = typeof body?.accountId === 'string' ? body.accountId.trim() : '';
  const fromAccountId =
    typeof body?.fromAccountId === 'string' && body.fromAccountId.trim()
      ? body.fromAccountId.trim()
      : accountId;
  const number =
    typeof body?.number === 'string' ? normalizeChannelUserId('whatsapp', body.number) : '';
  if (!action || !accountId || !/^\d{6,20}$/.test(number)) {
    throw error(400, 'action, number and accountId are required');
  }
  // A gateway claims at start, pairing and a 5-minute retry: 30/min is plenty, and it
  // keeps this a poor oracle for "is number X linked anywhere" (cross-org claims are
  // by design: one number must have one holder across every gateway).
  if (!checkRateLimit(`wa-claim:${serverId}`, 30, 60_000)) throw error(429, 'Too many requests');

  const db = getCoreDb();
  // Same gateway resolution as /member: an ambiguous alias proves no gateway, and the
  // token's org must be this gateway's org.
  const gateways = await db.execute<{ id: string; org_id: string | null }>(sql`
    select id, org_id from gateway
    where legacy_server_id = ${serverId} or id::text = ${serverId} limit 2
  `);
  if (gateways.length !== 1 || gateways[0].org_id !== orgId) throw error(401, 'Unauthorized');
  const gatewayId = gateways[0].id;

  if (action === 'release') {
    const released = await db.execute(sql`
      delete from whatsapp_number_claims
      where number = ${number} and gateway_id = ${gatewayId}::uuid and account_id = ${accountId}
      returning number
    `);
    return json({ released: released.length === 1 });
  }

  // The update only applies to this gateway's own claim (a repeat claim, or a pairing
  // rename from `fromAccountId`), so it returns a row; any other caller gets no row,
  // because the primary key refuses a second claim.
  const won = await db.execute(sql`
    insert into whatsapp_number_claims (number, gateway_id, account_id)
    values (${number}, ${gatewayId}::uuid, ${accountId})
    on conflict (number) do update set account_id = excluded.account_id
      where whatsapp_number_claims.gateway_id = excluded.gateway_id
        and whatsapp_number_claims.account_id in (excluded.account_id, ${fromAccountId})
    returning number
  `);
  if (won.length === 1) return json({ claimed: true });

  const holders = await db.execute<{
    account_id: string;
    gateway_name: string | null;
    org_id: string | null;
  }>(sql`
    select c.account_id, g.name as gateway_name, g.org_id
    from whatsapp_number_claims c left join gateway g on g.id = c.gateway_id
    where c.number = ${number} limit 1
  `);
  const holder = holders[0];
  // Another org's gateway and account names are never disclosed. A vanished holder
  // (released between the two statements) is reported as a conflict anyway; the
  // gateway's next start or health check claims again.
  if (!holder || holder.org_id !== orgId) {
    return json({ claimed: false, holder: { gateway: 'another organization', accountId: '' } });
  }
  return json({
    claimed: false,
    holder: { gateway: holder.gateway_name ?? 'another gateway', accountId: holder.account_id },
  });
};
