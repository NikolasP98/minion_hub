import { describe, expect, it } from 'vitest';
import { whatsappS1RequestSchema } from './whatsapp-s1-ingest-contract';

const scope = {
  orgId: '00000203-0000-4000-8000-000000000001',
  gatewayId: '00000203-0000-4000-8000-000000000002',
  bindingId: '00000203-0000-4000-8000-000000000003',
  attemptRevision: '1',
  accountId: 'synthetic-whatsapp-account',
};
const capture = {
  operationId: 'capture-operation',
  messageId: 'provider-event',
  clientId: 'ordinary-client-key',
  chatId: '+19995550101',
  senderId: '+19995550101',
  senderName: null,
  content: 'Synthetic message',
  occurredAt: 1760000000000,
};
const mapping = {
  operationId: 'mapping-operation',
  messageId: 'provider-event',
  carrierClientId: 'ordinary-client-key',
  source: 'history',
  oldChatId: '2031@lid',
  phoneChatId: '+19995550101',
};
const input = { version: 1, scope, capture: [capture], mapping: [mapping] };

describe('WhatsApp S1 ingest contract', () => {
  it('keeps independent capture and mapping operations for one provider event', () => {
    expect(whatsappS1RequestSchema.parse(input)).toEqual(input);
    expect(
      whatsappS1RequestSchema.safeParse({
        ...input,
        capture: [{ ...capture, chatId: '203-1@g.us', senderId: '2031@lid' }],
      }).success,
    ).toBe(true);
  });

  it.each([
    { ...input, version: 2 },
    { ...input, scope: { ...scope, attemptRevision: '0' } },
    { ...input, capture: [{ ...capture, agentId: 'not-an-ingest-field' }] },
    { ...input, capture: [{ ...capture, accountId: 'another-account' }] },
    { ...input, capture: [{ ...capture, operationId: '' }] },
    { ...input, capture: [{ ...capture, chatId: '2031@lid' }] },
    { ...input, capture: [{ ...capture, chatId: 'status@broadcast' }] },
    { ...input, mapping: [{ ...mapping, oldChatId: '203-1@g.us' }] },
    { ...input, mapping: [{ ...mapping, phoneChatId: '2031@lid' }] },
  ])('refuses an invalid or misclassified operation', (candidate) => {
    expect(whatsappS1RequestSchema.safeParse(candidate).success).toBe(false);
  });
});
