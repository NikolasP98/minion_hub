import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { withOrg, type LedgerTx } from '$server/db/pg-ledger-client';
import { isDevCopySlot } from './whatsapp-dev-copy.service';
import type { WhatsAppS1Scope } from './whatsapp-s1-ingest-contract';

class IngressScopeUnavailable extends Error {}

export type WhatsAppS1LockedScope = WhatsAppS1Scope & {
  memberMode: boolean;
  legacyGatewayId: string | null;
  admitNew: boolean;
};

/**
 * The normal gateway credential still serves ordinary traffic. The S1 grant
 * selects one dedicated receiving account independently and stays locked
 * together with its current channel policy until the operation commits.
 */
export async function withWhatsAppS1IngressScope<T>(
  credential: string | null,
  expected: WhatsAppS1Scope,
  work: (tx: LedgerTx, scope: WhatsAppS1LockedScope) => Promise<T>,
  currentApiRef?: string,
): Promise<T | null> {
  if (!credential || !/^[A-Za-z0-9_-]{32,256}$/.test(credential)) return null;
  if (isDevCopySlot(expected.accountId)) return null;

  const digest = createHash('sha256').update(credential, 'utf8').digest('hex');
  let locked: { scope: WhatsAppS1LockedScope; expiresAt: string } | undefined;
  try {
    return await withOrg(
      expected.orgId,
      async (tx) => {
        if (!locked) throw new IngressScopeUnavailable();
        const result = await work(tx, locked.scope);
        const [lease] = await tx.execute<{ current: boolean }>(
          sql`select ${locked.expiresAt}::timestamptz > clock_timestamp() as current`,
        );
        if (!lease?.current) throw new IngressScopeUnavailable();
        return result;
      },
      async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        const rows = await tx.execute<
          Omit<WhatsAppS1LockedScope, 'admitNew'> & { expiresAt: string }
        >(sql`
          select
            authority.org_id::text as "orgId",
            authority.gateway_id::text as "gatewayId",
            authority.id::text as "bindingId",
            authority.account_id as "accountId",
            authority.revision::text as "attemptRevision",
            authority.expires_at::text as "expiresAt",
            case when not exists (
              select 1 from gateway other
              where other.id <> g.id
                and (other.legacy_server_id = g.legacy_server_id
                     or other.id::text = g.legacy_server_id)
            ) then g.legacy_server_id end as "legacyGatewayId",
            coalesce(c.settings -> 'memberAgents', 'false'::jsonb) <> 'false'::jsonb
              as "memberMode"
          from whatsapp_s1_ingest_grants authority
          join gateway g on g.id = authority.gateway_id and g.org_id = authority.org_id
          join organizations o on o.id = authority.org_id and o.status = 'active'
          join channels c
            on c.id = authority.channel_id and c.tenant_id = authority.org_id
            and c.gateway_id = authority.gateway_id and c.account_id = authority.account_id
            and c.type = 'whatsapp' and c.enabled
          join gateway_org_revision policy
            on policy.org_id = authority.org_id and policy.gateway_id = authority.gateway_id
            and policy.revision = authority.policy_revision
          where authority.token_sha256 = ${digest}
            and authority.revoked_at is null
            and authority.expires_at > clock_timestamp()
            and authority.id = ${expected.bindingId}::uuid
            and authority.org_id = ${expected.orgId}::uuid
            and authority.gateway_id = ${expected.gatewayId}::uuid
            and authority.account_id = ${expected.accountId}
            and authority.revision::text = ${expected.attemptRevision}
          for share of authority, g, o, c, policy
        `);
        if (rows.length !== 1) throw new IngressScopeUnavailable();
        const { expiresAt, ...scope } = rows[0];
        const [admission] = currentApiRef
          ? await tx.execute<{ open: boolean }>(sql`
              select open from whatsapp_s1_admission
              where active_api_ref = ${currentApiRef}
              for share
            `)
          : [];
        locked = { scope: { ...scope, admitNew: admission?.open === true }, expiresAt };
      },
    );
  } catch (error) {
    if (error instanceof IngressScopeUnavailable) return null;
    throw error;
  }
}
