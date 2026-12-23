import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { LedgerTx } from '$server/db/pg-ledger-client';
import { isDevCopyClientId } from './whatsapp-dev-copy.service';
import {
  WHATSAPP_S1_VERSION,
  isWhatsAppS1PostgresText,
  type WhatsAppS1Mapping,
  type WhatsAppS1Receipt,
} from './whatsapp-s1-ingest-contract';
import type { WhatsAppS1LockedScope } from './whatsapp-s1-ingress-scope';

/** Validate the carrier independently of capture receipts. The caller already
 * holds the authenticated grant, channel and policy revision. */
export async function acceptWhatsAppS1Mapping(
  tx: LedgerTx,
  scope: WhatsAppS1LockedScope,
  mapping: WhatsAppS1Mapping,
): Promise<WhatsAppS1Receipt | null> {
  if (
    isDevCopyClientId(mapping.carrierClientId) ||
    ![mapping.operationId, mapping.messageId, mapping.carrierClientId].every(
      isWhatsAppS1PostgresText,
    )
  ) {
    return null;
  }

  const receipt = {
    version: WHATSAPP_S1_VERSION,
    kind: 'mapping',
    channel: 'whatsapp',
    orgId: scope.orgId,
    gatewayId: scope.gatewayId,
    bindingId: scope.bindingId,
    attemptRevision: scope.attemptRevision,
    accountId: scope.accountId,
    messageId: mapping.messageId,
    operationId: mapping.operationId,
    result: 'evidence-stored',
  } as const;
  const operationKey = JSON.stringify([
    scope.orgId,
    scope.bindingId,
    'mapping',
    mapping.operationId,
  ]);
  const fingerprint = createHash('sha256').update(JSON.stringify(mapping)).digest('hex');
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${operationKey}, 0))`);

  const [prior] = await tx.execute<{
    gateway_id: string;
    account_id: string;
    provider_message_id: string;
    operation_fingerprint: string;
  }>(sql`
    select gateway_id, account_id, provider_message_id, operation_fingerprint
    from whatsapp_s1_ingest_receipts
    where org_id = ${scope.orgId} and binding_id = ${scope.bindingId}::uuid
      and kind = 'mapping' and operation_id = ${mapping.operationId}
  `);
  if (prior) {
    return prior.gateway_id === scope.gatewayId &&
      prior.account_id === scope.accountId &&
      prior.provider_message_id === mapping.messageId &&
      prior.operation_fingerprint === fingerprint
      ? receipt
      : null;
  }
  if (!scope.admitNew) return null;

  const carrier = await tx.execute<{
    id: string;
    client_id: string;
    gateway_id: string | null;
    account_id: string | null;
    channel: string;
    direction: string;
    message_id: string | null;
    is_group: boolean | null;
    whatsapp_s1_capture: boolean;
    original_chat_id: string;
  }>(sql`
    select m.id, m.client_id, m.gateway_id, m.account_id, m.channel, m.direction,
      m.message_id, m.is_group, m.whatsapp_s1_capture,
      coalesce(original.original_chat_id, m.chat_id) as original_chat_id
    from messages m
    left join whatsapp_s1_action_chat_keys original
      on original.org_id = m.org_id and original.message_id = m.id
    where m.org_id = ${scope.orgId}
      and (m.client_id = ${mapping.carrierClientId} or
        (m.channel = 'whatsapp' and m.account_id = ${scope.accountId}
          and m.message_id = ${mapping.messageId}))
    limit 2
    for share of m
  `);
  if (carrier.length !== 1) return null;
  const [row] = carrier;
  if (
    row.channel !== 'whatsapp' ||
    row.account_id !== scope.accountId ||
    row.message_id !== mapping.messageId ||
    row.is_group === true ||
    (row.gateway_id !== scope.gatewayId &&
      (!scope.legacyGatewayId || row.gateway_id !== scope.legacyGatewayId)) ||
    (row.direction !== 'inbound' && row.direction !== 'outbound') ||
    (mapping.source === 'live' && row.direction !== 'inbound') ||
    (mapping.source === 'outbound' && row.direction !== 'outbound') ||
    (mapping.source !== 'live' && row.whatsapp_s1_capture) ||
    (row.original_chat_id !== mapping.oldChatId && row.original_chat_id !== mapping.phoneChatId)
  ) {
    return null;
  }

  await tx.execute(sql`
    insert into whatsapp_s1_mapping_evidence
      (org_id, binding_id, gateway_id, account_id, operation_id, carrier_id,
       carrier_chat_id, source, old_chat_id, phone_chat_id)
    values (${scope.orgId}, ${scope.bindingId}::uuid, ${scope.gatewayId}::uuid,
            ${scope.accountId}, ${mapping.operationId}, ${row.id}::uuid,
            ${row.original_chat_id}, ${mapping.source}, ${mapping.oldChatId}, ${mapping.phoneChatId})
  `);
  await tx.execute(sql`
    insert into whatsapp_s1_ingest_receipts
      (org_id, binding_id, gateway_id, account_id, kind, operation_id,
       provider_message_id, operation_fingerprint, result)
    values (${scope.orgId}, ${scope.bindingId}::uuid, ${scope.gatewayId}::uuid,
            ${scope.accountId}, 'mapping', ${mapping.operationId},
            ${mapping.messageId}, ${fingerprint}, 'evidence-stored')
  `);
  return receipt;
}
