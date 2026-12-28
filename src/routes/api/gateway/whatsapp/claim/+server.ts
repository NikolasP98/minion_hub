import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { waitUntil } from '@vercel/functions';
import { getCoreDb } from '$server/db/pg-client';
import { checkRateLimit } from '$server/auth/rate-limit';
import { normalizeChannelUserId } from '$server/identity/channel-claim.service';
import { upsertNotification } from '$server/services/inbox/inbox.service';
import { isPluginDisabledForOrg, resolveOrgPluginState } from '$server/services/plugin-org.service';
import { accountCustodyRoutesEnabled } from '$server/services/account-custody-switch';
import {
  checkDevCopy,
  claimDevCopy,
  consumeDevCopySend,
  isDevCopyPermitId,
  isDevCopyRecipient,
  isDevCopySlot,
  releaseDevCopy,
} from '$server/services/whatsapp-dev-copy.service';
import { guarded } from '$server/services/guarded-query';

type CoreDb = ReturnType<typeof getCoreDb>;
const OTHER_ORG = { claimed: false, holder: { gateway: 'another organization', accountId: '' } };

/** Spec 208: with WhatsApp off, an organisation is told nothing about WhatsApp. The asking side
 *  is read on the gateway that asked, a holder on production like other background work (OD-3).
 *  A switch that cannot be read keeps the alert. */
async function whatsappOff(db: CoreDb, tenantId: string, askingGatewayId?: string) {
  try {
    if (askingGatewayId)
      return await isPluginDisabledForOrg({ db, tenantId }, askingGatewayId, 'whatsapp');
    const { off } = await resolveOrgPluginState({ db, tenantId }, { buildChannel: 'prd' });
    return off.includes('whatsapp');
  } catch {
    return false;
  }
}

/** One inbox alert per side of a refused cross-org claim. Never throws: the refusal must
 *  still reach the gateway (an error answer makes it start the number anyway). */
async function alertRefusedClaim(
  db: CoreDb,
  claim: {
    number: string;
    gatewayId: string;
    gatewayName: string | null;
    accountId: string;
    orgId: string;
  },
  ownerOrgs: string[],
): Promise<void> {
  const masked = `…${claim.number.slice(-3)}`;
  // TODO(handoff): Localize alert copy per viewer. This producer uses fixed Spanish
  // like the existing inbox rules. See proposals/2026-12-06-whatsapp-claim-org-rule.md.
  const sides = [
    {
      org: claim.orgId,
      title: `WhatsApp ${masked} pertenece a otra organización · no se inició en ${claim.gatewayName ?? 'este gateway'}`,
    },
    ...ownerOrgs
      .filter((org) => org !== claim.orgId)
      .map((org) => ({
        org,
        title: `WhatsApp ${masked}: un gateway de otra organización intentó usar este número`,
      })),
  ];
  for (const [index, side] of sides.entries()) {
    if (await whatsappOff(db, side.org, index === 0 ? claim.gatewayId : undefined)) continue;
    try {
      await upsertNotification(
        { db, tenantId: side.org },
        {
          scope: 'role',
          orgId: side.org,
          capability: 'channels:manage',
          kind: 'channel.whatsapp_claim_refused',
          severity: 'critical',
          title: side.title,
          body: null,
          href: '/settings?s=comms',
          subjectType: 'whatsapp_number',
          subjectId: masked,
          // Fixed per number, asking gateway and side: the 5-minute retry never adds a row.
          dedupeKey: `wa-claim-refused:${claim.number}:${claim.gatewayId}:${side.org}`,
          data: { number: masked },
        },
      );
    } catch (e) {
      // Static context only: a database error can carry the bound number and gateway ids.
      console.error('[whatsapp/claim] refused-claim alert failed', {
        side: index === 0 ? 'asking' : 'holder',
        error: e instanceof Error ? e.name : 'unknown',
      });
    }
  }
}

/**
 * Gateway → hub: may this gateway account run this WhatsApp number? (meta proposal
 * 2026-12-02-whatsapp-stop-unrequested-relinks, slice S1.)
 *
 * One primary claim per number. New clients can request a separate manual-only
 * dev-copy slot with its own actions below. Old callers cannot create one.
 * Auth = the gateway server token + x-minion-server-id, as for /member.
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
    permitId?: unknown;
    to?: unknown;
    text?: unknown;
    holder?: unknown;
    generation?: unknown;
  } | null;
  const action = body?.action;
  const devAction =
    action === 'can-pair-dev-copy' ||
    action === 'claim-dev-copy' ||
    action === 'check-dev-copy' ||
    action === 'release-dev-copy' ||
    action === 'consume-dev-copy-send';
  const accountId = typeof body?.accountId === 'string' ? body.accountId.trim() : '';
  const fromAccountId =
    typeof body?.fromAccountId === 'string' && body.fromAccountId.trim()
      ? body.fromAccountId.trim()
      : accountId;
  const number =
    typeof body?.number === 'string' ? normalizeChannelUserId('whatsapp', body.number) : '';
  if (
    (!devAction && action !== 'claim' && action !== 'release') ||
    !accountId ||
    accountId.length > 200 ||
    (action !== 'consume-dev-copy-send' &&
      action !== 'can-pair-dev-copy' &&
      !/^\d{6,20}$/.test(number)) ||
    devAction !== isDevCopySlot(accountId)
  ) {
    throw error(400, 'action, number and accountId are required');
  }
  // A gateway claims at start, pairing and a 5-minute retry: 30/min is plenty, and it
  // keeps this a poor oracle for "is number X linked anywhere" (cross-org claims are
  // by design: one number must have one holder across every gateway).
  if (!checkRateLimit(`wa-claim:${serverId}`, 30, 60_000)) throw error(429, 'Too many requests');

  const db = getCoreDb();
  // Same gateway resolution as /member: an ambiguous alias proves no gateway, and the
  // token's org must be this gateway's org.
  const gateways = await db.execute<{
    id: string;
    org_id: string | null;
    name: string | null;
    channel: string;
  }>(sql`
    select id, org_id, name, channel from gateway
    where legacy_server_id = ${serverId} or id::text = ${serverId} limit 2
  `);
  if (gateways.length !== 1 || gateways[0].org_id !== orgId) throw error(401, 'Unauthorized');
  const gatewayId = gateways[0].id;

  if (action === 'release-dev-copy') {
    // An old Dev registration can be demoted, but can still clean up only its own row.
    return json({ released: await releaseDevCopy(db, gatewayId, number, accountId) });
  }
  if (devAction && gateways[0].channel !== 'dev') throw error(403, 'A Dev gateway is required');
  if (action === 'can-pair-dev-copy') return json({ authorized: true, mode: 'dev-copy' });
  if (action === 'claim-dev-copy' || action === 'check-dev-copy') {
    const decision = await (action === 'claim-dev-copy' ? claimDevCopy : checkDevCopy)(
      db,
      gatewayId,
      number,
      accountId,
    );
    if (action === 'claim-dev-copy' && decision.refusingOrgId) {
      // Both organisations get the ordinary refused-claim alerts (spec 199 FR-002b), addressed
      // from the deciding statement. The refusal is answered first: on Vercel the request
      // lifecycle keeps the alerts running, elsewhere they run detached.
      const claimInfo = { number, gatewayId, gatewayName: gateways[0].name, accountId, orgId };
      waitUntil(alertRefusedClaim(db, claimInfo, [decision.refusingOrgId]));
    }
    return json(decision.granted ? { claimed: true, mode: 'dev-copy' } : { claimed: false });
  }
  if (action === 'consume-dev-copy-send') {
    const { permitId, to, text } = body ?? {};
    if (
      !isDevCopyPermitId(permitId) ||
      !isDevCopyRecipient(to) ||
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > 2000
    ) {
      throw error(400, 'Invalid dev-copy send');
    }
    return json({
      authorized: await consumeDevCopySend(db, gatewayId, permitId, { accountId, to, text }),
    });
  }

  // Spec 204 step 3.1: a custody-managed number (a `managed` PRD custody row) moves only in
  // a custody transaction. The holder's own refresh is not a change and is accepted: it must
  // name the holder tuple and current generation, because every task of one gateway shares
  // the gateway row (review 860-M1). Any other claim, rename or release is refused.
  // `observe` rows never make a number managed.
  const custodyHolder = body?.holder;
  const holderJson =
    custodyHolder && typeof custodyHolder === 'object' && !Array.isArray(custodyHolder)
      ? JSON.stringify(custodyHolder)
      : null;
  const holderGeneration =
    typeof body?.generation === 'number' && Number.isSafeInteger(body.generation)
      ? body.generation
      : null;
  // Kill switch off ⇒ custody rows are ignored and the legacy claim path applies.
  const custody = !accountCustodyRoutesEnabled()
    ? []
    : // Review R2-m1: this query carries the holder tuple; keep a driver error out of the log.
      await guarded(
        'whatsapp-claim custody',
        db.execute<{ claimed: boolean }>(sql`
    select (
      ${holderJson}::text is not null and ${holderGeneration}::bigint is not null
      and a.generation = ${holderGeneration}::bigint and a.state in ('held', 'draining')
      and a.isolation_proof_ref is null
      and account_custody_holder_valid(${holderJson}::text::jsonb)
      and account_custody_is_holder(a, ${holderJson}::text::jsonb)
      and exists (
        select 1 from whatsapp_number_claims c
         where c.number = ${number} and c.gateway_id = ${gatewayId}::uuid
           and c.account_id = ${accountId}
      )
    ) as claimed
    from account_custody a
    where a.plugin = 'whatsapp' and a.environment = 'prd' and a.mode = 'managed'
      and a.provider_claim = ${number}
      -- Only a custody row of the org that owns the number gates it.
      and exists (
        select 1 from channels ch
         where ch.type = 'whatsapp' and ch.tenant_id = a.org_id
           and regexp_replace(ch.account_id, '[^0-9]', '', 'g') = ${number}
      )
    limit 1
  `),
      );
  if (custody.length === 1) {
    if (action === 'release') return json({ released: false });
    if (custody[0].claimed) return json({ claimed: true });
    return json({ claimed: false, holder: { gateway: 'account custody', accountId: '' } });
  }

  if (action === 'release') {
    const released = await db.execute(sql`
      delete from whatsapp_number_claims
      where number = ${number} and gateway_id = ${gatewayId}::uuid and account_id = ${accountId}
      returning number
    `);
    return json({ released: released.length === 1 });
  }

  // Only the number's own organization may claim it (meta proposal
  // 2026-12-06-whatsapp-claim-org-rule): allowed when the hub has no channel row for the
  // number (first pairing), a row is this org's, or a row is on this gateway (its synced
  // config carries the number, e.g. a gateway hosting another org's account).
  // TODO(handoff): Validate accountOrgs at channel sync. The last clause relies on
  // gateway-reported rows, which can be self-attested or stale. See
  // proposals/2026-12-06-whatsapp-claim-org-rule.md.
  // TODO(handoff): Add pairing proof before classifying ownership. Without it, an
  // authenticated caller can probe ownership and generate alerts for distinct numbers.
  // See proposals/2026-12-06-whatsapp-claim-org-rule.md.
  const owners = await db.execute<{ tenant_id: string; gateway_id: string | null }>(sql`
    select distinct tenant_id, gateway_id from channels
    where type = 'whatsapp' and regexp_replace(account_id, '[^0-9]', '', 'g') = ${number}
  `);
  const claimInfo = { number, gatewayId, gatewayName: gateways[0].name, accountId, orgId };
  if (
    owners.length > 0 &&
    !owners.some((o) => o.tenant_id === orgId || o.gateway_id === gatewayId)
  ) {
    await alertRefusedClaim(db, claimInfo, [...new Set(owners.map((o) => o.tenant_id))]);
    return json(OTHER_ORG);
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
    if (holder?.org_id) await alertRefusedClaim(db, claimInfo, [holder.org_id]);
    return json(OTHER_ORG);
  }
  return json({
    claimed: false,
    holder: { gateway: holder.gateway_name ?? 'another gateway', accountId: holder.account_id },
  });
};
