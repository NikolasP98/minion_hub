import type { SeedContext } from './db';
import { matrixUuid } from './ids';

export const WHATSAPP_S1_QA_ORG = matrixUuid('whatsapp-s1.org.retained-history');
export const WHATSAPP_S1_QA_ORDINARY = matrixUuid('whatsapp-s1.message.ordinary');
export const WHATSAPP_S1_QA_CAPTURE = matrixUuid('whatsapp-s1.message.captured');

/** Retained history in an isolated QA organisation with no gateway or ingest grant. */
export async function seed({ sql, register }: SeedContext): Promise<void> {
  const accountId = 'qa-retained-wa-account';
  const chatId = '+12025550143';
  await sql.begin(async (tx) => {
    await tx`
      insert into organizations (id, name, slug, kind)
      values (${WHATSAPP_S1_QA_ORG}, 'QA WhatsApp Retained History', 'qa-whatsapp-s1-history', 'personal')
      on conflict (id) do nothing
    `;
    await tx`
      insert into messages
        (id, org_id, client_id, direction, channel, account_id, chat_id, message_id, content, occurred_at)
      values (${WHATSAPP_S1_QA_ORDINARY}, ${WHATSAPP_S1_QA_ORG}, 'qa-wa-history-ordinary',
              'inbound', 'whatsapp', ${accountId}, ${chatId}, 'qa-wa-event-ordinary',
              'Ordinary QA history', '2026-01-02T12:00:00Z')
      on conflict (id) do nothing
    `;
    await tx`
      insert into messages
        (id, org_id, client_id, direction, channel, account_id, chat_id, message_id, content, occurred_at,
         whatsapp_s1_capture)
      values (${WHATSAPP_S1_QA_CAPTURE}, ${WHATSAPP_S1_QA_ORG}, 'qa-wa-history-captured',
              'inbound', 'whatsapp', ${accountId}, ${chatId}, 'qa-wa-event-captured',
              'Captured QA history', '2026-01-02T12:05:00Z', true)
      on conflict (id) do nothing
    `;
  });

  register('whatsapp-s1.org.retained-history', {
    table: 'organizations',
    where: { id: WHATSAPP_S1_QA_ORG },
  });
  register('whatsapp-s1.message.ordinary', {
    table: 'messages',
    where: { id: WHATSAPP_S1_QA_ORDINARY, whatsapp_s1_capture: false },
  });
  register('whatsapp-s1.message.captured', {
    table: 'messages',
    where: { id: WHATSAPP_S1_QA_CAPTURE, whatsapp_s1_capture: true },
  });
  register('whatsapp-s1.grant.absent', {
    table: 'whatsapp_s1_ingest_grants',
    where: { org_id: WHATSAPP_S1_QA_ORG },
    expect: 'absent',
  });
}
