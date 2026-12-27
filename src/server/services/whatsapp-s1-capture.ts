import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { LedgerTx } from '$server/db/pg-ledger-client';
import { isDevCopyClientId } from './whatsapp-dev-copy.service';
import {
  WHATSAPP_S1_VERSION,
  isWhatsAppS1PostgresText,
  type WhatsAppS1Capture,
  type WhatsAppS1Receipt,
} from './whatsapp-s1-ingest-contract';
import type { WhatsAppS1LockedScope } from './whatsapp-s1-ingress-scope';

type CaptureResult = 'stored' | 'already-present';

/** The caller already holds the current S1 grant and account locks. */
export async function acceptWhatsAppS1Capture(
  tx: LedgerTx,
  scope: WhatsAppS1LockedScope,
  capture: WhatsAppS1Capture,
): Promise<WhatsAppS1Receipt | null> {
  const texts = [capture.operationId, capture.messageId, capture.clientId, capture.content];
  if (capture.senderName !== null) texts.push(capture.senderName);
  if (
    scope.memberMode ||
    isDevCopyClientId(capture.clientId) ||
    !texts.every(isWhatsAppS1PostgresText)
  ) {
    return null;
  }

  const identity = {
    version: WHATSAPP_S1_VERSION,
    kind: 'capture',
    channel: 'whatsapp',
    orgId: scope.orgId,
    gatewayId: scope.gatewayId,
    bindingId: scope.bindingId,
    attemptRevision: scope.attemptRevision,
    accountId: scope.accountId,
    messageId: capture.messageId,
    operationId: capture.operationId,
  } as const;
  const operationKey = JSON.stringify([
    scope.orgId,
    scope.bindingId,
    'capture',
    capture.operationId,
  ]);
  const fingerprint = createHash('sha256').update(JSON.stringify(capture)).digest('hex');
  // Serialise repeated operations before touching a ledger row. A changed body
  // cannot commit a second row while the first delivery records its receipt.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${operationKey}, 0))`);
  const [prior] = await tx.execute<{
    gateway_id: string;
    account_id: string;
    provider_message_id: string;
    operation_fingerprint: string;
    result: CaptureResult;
  }>(sql`
    select gateway_id, account_id, provider_message_id, operation_fingerprint, result
    from whatsapp_s1_ingest_receipts
    where org_id = ${scope.orgId} and binding_id = ${scope.bindingId}::uuid
      and kind = 'capture' and operation_id = ${capture.operationId}
  `);
  if (prior) {
    if (
      prior.gateway_id !== scope.gatewayId ||
      prior.account_id !== scope.accountId ||
      prior.provider_message_id !== capture.messageId ||
      prior.operation_fingerprint !== fingerprint
    ) {
      return null;
    }
    return { ...identity, result: prior.result };
  }
  if (!scope.admitNew) return null;

  const timestamp = capture.occurredAt === null ? null : new Date(capture.occurredAt).toISOString();
  const added = await tx.execute<{ id: string }>(sql`
    insert into messages
      (org_id, gateway_id, account_id, channel, direction, client_id, message_id,
       chat_id, sender_id, sender_name, is_group, is_bot, content, occurred_at,
       whatsapp_s1_capture)
    values (${scope.orgId}, ${scope.gatewayId}, ${scope.accountId}, 'whatsapp',
            'inbound', ${capture.clientId}, ${capture.messageId}, ${capture.chatId},
            ${capture.senderId}, ${capture.senderName}, ${capture.chatId.endsWith('@g.us')},
            false, ${capture.content}, ${timestamp}::timestamptz, true)
    on conflict do nothing
    returning id
  `);

  if (added.length === 0) {
    // A collision on either effective key must identify exactly one existing
    // provider row in the same account and verified Gateway. Do not rewrite it.
    const existing = await tx.execute<{
      gateway_id: string | null;
      account_id: string | null;
      channel: string;
      direction: string;
      message_id: string | null;
    }>(sql`
      select gateway_id, account_id, channel, direction, message_id from messages
      where org_id = ${scope.orgId}
        and (client_id = ${capture.clientId} or
          (channel = 'whatsapp' and account_id = ${scope.accountId}
            and message_id = ${capture.messageId}))
      limit 2
    `);
    if (existing.length !== 1) return null;
    const [row] = existing;
    if (
      row.channel !== 'whatsapp' ||
      row.direction !== 'inbound' ||
      row.account_id !== scope.accountId ||
      row.message_id !== capture.messageId ||
      (row.gateway_id !== scope.gatewayId &&
        (!scope.legacyGatewayId || row.gateway_id !== scope.legacyGatewayId))
    ) {
      return null;
    }
  }

  const result: CaptureResult = added.length > 0 ? 'stored' : 'already-present';
  await tx.execute(sql`
    insert into whatsapp_s1_ingest_receipts
      (org_id, binding_id, gateway_id, account_id, kind, operation_id,
       provider_message_id, operation_fingerprint, result)
    values (${scope.orgId}, ${scope.bindingId}::uuid, ${scope.gatewayId}::uuid,
            ${scope.accountId}, 'capture', ${capture.operationId},
            ${capture.messageId}, ${fingerprint}, ${result})
  `);
  return { ...identity, result };
}
