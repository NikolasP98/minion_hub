import { createHash, randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import type { getCoreDb } from '$server/db/pg-client';
import { upsertNotification } from './inbox/inbox.service';

type Db = ReturnType<typeof getCoreDb>;
const SLOT = /^dev-copy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGITS = /^[1-9][0-9]{5,14}$/;

export function isDevCopySlot(accountId: unknown): accountId is string {
  return typeof accountId === 'string' && SLOT.test(accountId);
}

export function isDevCopyClientId(clientId: unknown): boolean {
  return (
    typeof clientId === 'string' &&
    clientId.startsWith('whatsapp:') &&
    isDevCopySlot(clientId.split(':')[1])
  );
}

export function isDevCopyPermitId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function isDevCopyRecipient(value: unknown): value is string {
  return typeof value === 'string' && DIGITS.test(value);
}

export type DevCopyText = { accountId: string; to: string; text: string };

function hashPayload(input: DevCopyText): string {
  return createHash('sha256')
    .update(JSON.stringify([input.accountId, input.to, input.text]))
    .digest('hex');
}

/**
 * The one admission rule for a dev copy, checked at the claim and on every later use:
 * no gateway in another organisation holds the number's primary claim. With no holder
 * left, a confirmed copy stays isolated (spec 199 FR-002). A future "approved by the
 * holding organisation" condition belongs here, and only here.
 */
function holderAdmits(number: SQL | string, devGateway: SQL) {
  return sql`not exists (
    select 1 from whatsapp_number_claims h join gateway hg on hg.id = h.gateway_id
    where h.number = ${number} and hg.org_id is distinct from ${devGateway}.org_id
  )`;
}

/** Grant beside an existing production claim. Never UPDATE the incumbent. */
export async function claimDevCopy(db: Db, gatewayId: string, number: string, accountId: string) {
  // Read and lock the production claimant in the same statement that grants.
  // A second candidate that loses either unique constraint cannot acquire the slot.
  const rows = await db.execute<{ org_id: string | null; primary_gateway_id: string }>(sql`
    with incumbent as (
      select c.gateway_id, prd.org_id
      from whatsapp_number_claims c join gateway prd on prd.id = c.gateway_id
      where c.number = ${number} and prd.channel = 'prd'
      for share of c, prd
    ), inserted as (
      insert into whatsapp_dev_copy_claims (number, gateway_id, account_id)
      select ${number}, dev.id, ${accountId}
      from gateway dev cross join incumbent
      where dev.id = ${gatewayId}::uuid and dev.channel = 'dev'
        and ${holderAdmits(number, sql`dev`)}
      on conflict do nothing returning number
    )
    select org_id, gateway_id as primary_gateway_id from incumbent cross join inserted
  `);
  if (rows.length === 0) {
    // A request retried by the very same candidate is idempotent. New QR attempts
    // always use a different slot, so they cannot use this response.
    return checkDevCopy(db, gatewayId, number, accountId);
  }
  const { org_id: orgId, primary_gateway_id: primaryGatewayId } = rows[0];
  if (orgId) {
    const masked = `…${number.slice(-3)}`;
    try {
      await upsertNotification(
        { db, tenantId: orgId },
        {
          scope: 'role',
          orgId,
          capability: 'channels:manage',
          kind: 'channel.whatsapp_dev_copy_linked',
          severity: 'info',
          title: `WhatsApp ${masked}: se vinculó un dispositivo de desarrollo`,
          href: '/settings?s=comms',
          subjectType: 'whatsapp_number',
          subjectId: masked,
          dedupeKey: `wa-dev-copy:${primaryGatewayId}:${number}`,
        },
      );
    } catch {
      // Optional informational notice is not a claim prerequisite.
      console.warn('[whatsapp/dev-copy] informational notice not recorded');
    }
  }
  return true;
}

export async function checkDevCopy(db: Db, gatewayId: string, number: string, accountId: string) {
  const rows = await db.execute(sql`
    select 1 from whatsapp_dev_copy_claims c join gateway g on g.id = c.gateway_id
    where c.number = ${number} and c.gateway_id = ${gatewayId}::uuid
      and c.account_id = ${accountId} and g.channel = 'dev'
      and ${holderAdmits(sql`c.number`, sql`g`)}
  `);
  return rows.length === 1;
}

export async function releaseDevCopy(db: Db, gatewayId: string, number: string, accountId: string) {
  const rows = await db.execute(sql`
    delete from whatsapp_dev_copy_claims
    where number = ${number} and gateway_id = ${gatewayId}::uuid and account_id = ${accountId}
    returning number
  `);
  return rows.length === 1;
}

export async function listDevCopies(db: Db, gatewayId: string, orgId: string) {
  return db.execute<{ accountId: string; lastDigits: string }>(sql`
    select c.account_id as "accountId", right(c.number, 3) as "lastDigits"
    from whatsapp_dev_copy_claims c join gateway g on g.id = c.gateway_id
    where g.id = ${gatewayId}::uuid and g.org_id = ${orgId}::uuid and g.channel = 'dev'
    order by c.claimed_at desc
  `);
}

/** Trusted Hub fallback after the gateway confirmed local removal. */
export async function finalizeDevCopyRemoval(
  db: Db,
  gatewayId: string,
  orgId: string,
  accountId: string,
) {
  await db.execute(sql`
    delete from whatsapp_dev_copy_claims c using gateway g
    where g.id = c.gateway_id and g.id = ${gatewayId}::uuid and g.channel = 'dev'
      and g.org_id = ${orgId}::uuid and c.account_id = ${accountId}
  `);
}

export async function issueDevCopySend(
  db: Db,
  gatewayId: string,
  orgId: string,
  input: DevCopyText,
) {
  const id = randomUUID();
  const rows = await db.execute(sql`
    with expired as (delete from whatsapp_dev_copy_sends where expires_at <= clock_timestamp())
    insert into whatsapp_dev_copy_sends (id, number, gateway_id, account_id, payload_hash, expires_at)
    select ${id}::uuid, c.number, c.gateway_id, c.account_id, ${hashPayload(input)},
      clock_timestamp() + interval '30 seconds'
    from whatsapp_dev_copy_claims c join gateway g on g.id = c.gateway_id
    where g.id = ${gatewayId}::uuid and g.org_id = ${orgId}::uuid and g.channel = 'dev'
      and c.account_id = ${input.accountId} and c.number <> ${input.to}
      and ${holderAdmits(sql`c.number`, sql`g`)}
    returning id
  `);
  return rows.length === 1 ? id : null;
}

export async function consumeDevCopySend(
  db: Db,
  gatewayId: string,
  id: string,
  input: DevCopyText,
) {
  const rows = await db.execute(sql`
    delete from whatsapp_dev_copy_sends p using whatsapp_dev_copy_claims c, gateway g
    where p.id = ${id}::uuid and p.gateway_id = ${gatewayId}::uuid
      and p.account_id = ${input.accountId} and p.payload_hash = ${hashPayload(input)}
      and p.expires_at > clock_timestamp()
      and c.number = p.number and c.gateway_id = p.gateway_id and c.account_id = p.account_id
      and g.id = c.gateway_id and g.channel = 'dev'
      and ${holderAdmits(sql`c.number`, sql`g`)}
    returning p.id
  `);
  return rows.length === 1;
}
