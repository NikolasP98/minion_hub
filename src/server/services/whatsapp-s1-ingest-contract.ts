import { z } from 'zod';

export const WHATSAPP_S1_VERSION = 1;
export const WHATSAPP_S1_PROTOCOL_HEADER = 'x-minion-ledger-protocol';
export const WHATSAPP_S1_PROTOCOL = 'whatsapp-s1';

/** PostgreSQL UTF-8 text cannot preserve a NUL or an unpaired UTF-16 surrogate. */
export function isWhatsAppS1PostgresText(value: string): boolean {
  return !/[\u0000\p{Cs}]/u.test(value);
}

const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
const directChat = z.string().regex(/^\+[1-9]\d{1,14}$/);
const groupChat = z.string().regex(/^\d{1,30}(?:-\d{1,30})?@g\.us$/);
const oldLid = z.string().regex(/^\d{1,30}@(hosted\.)?lid$/);
const phoneJid = z.string().regex(/^\d{1,15}(?::\d{1,6})?@s\.whatsapp\.net$/);

const providerEvent = {
  operationId: identifier,
  messageId: identifier,
};

const capture = z.strictObject({
  ...providerEvent,
  clientId: identifier,
  chatId: z.union([directChat, groupChat]),
  senderId: z.union([directChat, oldLid, phoneJid]).nullable(),
  senderName: z.string().max(1024).nullable(),
  content: z.string().min(1).max(131_072),
  occurredAt: z.number().int().min(0).max(8_640_000_000_000_000).nullable(),
});

const mapping = z.strictObject({
  ...providerEvent,
  carrierClientId: identifier,
  source: z.enum(['live', 'history', 'outbound']),
  oldChatId: oldLid,
  phoneChatId: directChat,
});

const scope = z.strictObject({
  orgId: z.uuid(),
  gatewayId: z.uuid(),
  bindingId: z.uuid(),
  attemptRevision: z.string().regex(/^[1-9]\d{0,18}$/),
  accountId: identifier.refine(isWhatsAppS1PostgresText),
});

// The authenticated binding owns the entire batch. Account, channel and routing
// claims cannot vary per operation.
export const whatsappS1RequestSchema = z.strictObject({
  version: z.literal(WHATSAPP_S1_VERSION),
  scope,
  capture: z.array(capture).max(100).default([]),
  mapping: z.array(mapping).max(100).default([]),
});

export type WhatsAppS1Request = z.infer<typeof whatsappS1RequestSchema>;
export type WhatsAppS1Scope = z.infer<typeof scope>;
export type WhatsAppS1Capture = z.infer<typeof capture>;
export type WhatsAppS1Mapping = z.infer<typeof mapping>;

type WhatsAppS1ReceiptIdentity = WhatsAppS1Scope & {
  version: typeof WHATSAPP_S1_VERSION;
  channel: 'whatsapp';
  messageId: string;
  operationId: string;
};

export type WhatsAppS1Receipt = WhatsAppS1ReceiptIdentity &
  (
    | { kind: 'capture'; result: 'stored' | 'already-present' }
    | { kind: 'mapping'; result: 'evidence-stored' }
  );
