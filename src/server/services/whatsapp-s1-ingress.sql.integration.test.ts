import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closePgPools } from '$server/db/pg-pool';
import { getCoreDb } from '$server/db/pg-client';
import { withOrgCore } from '$server/db/with-org-core';
import { validateMarkedLoopbackPostgres } from '../../../scripts/qc/loopback-postgres';
import {
  applyRoutingPatches,
  getMessageIngestStats,
  insertMessagesDetailed,
  type IngestRow,
} from './messages.service';
import { acceptWhatsAppS1Capture } from './whatsapp-s1-capture';
import type { WhatsAppS1Capture, WhatsAppS1Mapping } from './whatsapp-s1-ingest-contract';
import { withWhatsAppS1IngressScope } from './whatsapp-s1-ingress-scope';
import { acceptWhatsAppS1Mapping } from './whatsapp-s1-mapping';
import { advanceWhatsAppS1Repair } from './whatsapp-s1-repair';
import { ensureCrmContact } from './crm-contact-ensure';
import { syncContactsFromLedger } from './crm-contacts.service';
import { mergeContacts } from './crm-cleanup.service';
import { POST as ingest } from '../../routes/api/messages/ingest/+server';

vi.mock('$env/dynamic/private', () => ({
  env: { SUPABASE_DB_URL: process.env.HUB_TEST_DB_URL },
}));
const { enqueueConversationBrainChanges } = vi.hoisted(() => ({
  enqueueConversationBrainChanges: vi.fn(),
}));
vi.mock('./brain-corpus-jobs.service', () => ({ enqueueConversationBrainChanges }));

const markerName =
  process.env.REQUIRE_QA_NATIVE_POSTGRES === '1'
    ? 'REQUIRE_QA_NATIVE_POSTGRES'
    : 'REQUIRE_WHATSAPP_S1_POSTGRES';
const marker = process.env[markerName];

describe.runIf(marker === '1')('WhatsApp S1 scoped ingress and exact capture receipts', () => {
  const orgId = randomUUID();
  const gatewayId = randomUUID();
  const legacyGatewayId = `legacy-${gatewayId}`;
  const bindingId = randomUUID();
  const apiRef = randomBytes(20).toString('hex');
  const workerRef = randomBytes(20).toString('hex');
  const accountId = `fixture-${randomUUID()}`;
  const scope = { orgId, gatewayId, bindingId, accountId, attemptRevision: '1' };
  const credential = randomBytes(32).toString('base64url');
  const capture: WhatsAppS1Capture = {
    operationId: 'capture-one',
    messageId: 'fixture-event-one',
    clientId: 'fixture-client-id',
    chatId: '+19995550101',
    senderId: '+19995550101',
    senderName: null,
    content: 'Synthetic only',
    occurredAt: 1760000000000,
  };
  let owner: ReturnType<typeof postgres> | undefined;
  let seeded = false;

  beforeAll(async () => {
    const url = validateMarkedLoopbackPostgres(process.env.HUB_TEST_DB_URL, marker, markerName);
    owner = postgres(url.href, { max: 1, prepare: false, connect_timeout: 3 });
    const [database] = await owner<{ marker: string | null }[]>`
      select shobj_description(oid, 'pg_database') as marker
      from pg_database where datname = current_database()
    `;
    if (database?.marker !== 'minion-hub-qa:v1') {
      throw new Error('The S1 ingress fixture requires the QA bootstrap marker.');
    }
    await owner.begin(async (tx) => {
      await tx`insert into organizations (id, name) values (${orgId}, 'Test organisation')`;
      await tx`
      insert into gateway (id, org_id, legacy_server_id, name, url)
      values (${gatewayId}, ${orgId}, ${legacyGatewayId}, 'Test gateway', 'https://gateway.invalid')
      `;
      await tx`
        insert into channels (id, tenant_id, gateway_id, type, label, account_id, replies)
        values (${accountId}, ${orgId}, ${gatewayId}, 'whatsapp', 'Test account', ${accountId}, 'none')
      `;
    });
    seeded = true;
    const digest = createHash('sha256').update(credential).digest('hex');
    await owner`
      insert into whatsapp_s1_admission
        (active_api_ref, active_worker_ref, api_floor_ref, worker_floor_ref, open, qualified_at)
      values (${apiRef}, ${workerRef}, ${apiRef}, ${workerRef}, true, now())
    `;
    await owner`
      insert into whatsapp_s1_ingest_grants
        (id, token_sha256, org_id, gateway_id, channel_id, account_id, policy_revision, expires_at)
      select ${bindingId}, ${digest}, ${orgId}, ${gatewayId}, ${accountId}, ${accountId},
             revision, clock_timestamp() + interval '10 minutes'
      from gateway_org_revision
      where org_id = ${orgId} and gateway_id = ${gatewayId}
    `;
  });

  afterAll(async () => {
    try {
      if (owner && seeded) {
        await owner.begin(async (tx) => {
          await tx`delete from whatsapp_s1_mapping_evidence where org_id = ${orgId}`;
          await tx`delete from whatsapp_s1_ingest_receipts where org_id = ${orgId}`;
          await tx`delete from whatsapp_s1_repair_decisions where org_id = ${orgId}`;
          await tx`delete from whatsapp_s1_ingest_grants where org_id = ${orgId}`;
          await tx`delete from whatsapp_s1_admission where active_api_ref = ${apiRef}`;
          await tx`delete from messages where org_id = ${orgId}`;
          await tx`delete from crm_contacts where org_id = ${orgId}`;
          await tx`delete from channels where tenant_id = ${orgId}`;
          await tx`delete from gateway where id = ${gatewayId}`;
          await tx`delete from organizations where id = ${orgId}`;
        });
      }
    } finally {
      await Promise.all([owner?.end({ timeout: 5 }), closePgPools()]);
    }
  });

  const accept = (operation: WhatsAppS1Capture, expected = scope) =>
    withWhatsAppS1IngressScope(
      credential,
      expected,
      (tx, bound) => acceptWhatsAppS1Capture(tx, bound, operation),
      apiRef,
    );
  const acceptMapping = (operation: WhatsAppS1Mapping) =>
    withWhatsAppS1IngressScope(
      credential,
      scope,
      (tx, bound) => acceptWhatsAppS1Mapping(tx, bound, operation),
      apiRef,
    );
  const repair = (operation: WhatsAppS1Mapping, advance = advanceWhatsAppS1Repair) =>
    advance(
      { org_id: orgId, binding_id: bindingId, operation_id: operation.operationId },
      workerRef,
    );

  it('settles only the current scoped operation and leaves matching earlier rows immutable', async () => {
    await expect(
      withWhatsAppS1IngressScope(credential, scope, (tx, bound) =>
        acceptWhatsAppS1Capture(tx, bound, capture),
      ),
    ).resolves.toBeNull();
    const stored = await accept(capture);
    expect(stored).toEqual({
      ...scope,
      version: 1,
      channel: 'whatsapp',
      kind: 'capture',
      messageId: capture.messageId,
      operationId: capture.operationId,
      result: 'stored',
    });
    await expect(accept(capture)).resolves.toEqual(stored);
    await expect(accept({ ...capture, content: 'Changed' })).resolves.toBeNull();
    await expect(accept(capture, { ...scope, orgId: randomUUID() })).resolves.toBeNull();
    await expect(accept(capture, { ...scope, bindingId: randomUUID() })).resolves.toBeNull();
    await expect(accept(capture, { ...scope, attemptRevision: '2' })).resolves.toBeNull();
    const deniedWork = vi.fn();
    await expect(
      withWhatsAppS1IngressScope(randomBytes(32).toString('base64url'), scope, deniedWork),
    ).resolves.toBeNull();
    expect(deniedWork).not.toHaveBeenCalled();

    await owner!`
      insert into messages
        (org_id, gateway_id, client_id, direction, channel, account_id, chat_id, message_id, content)
    values (${orgId}, ${legacyGatewayId}, 'ordinary-client', 'inbound', 'whatsapp', ${accountId},
              ${capture.chatId}, 'ordinary-provider', 'Ordinary control')
    `;
    const [before] = await owner!`select * from messages where org_id = ${orgId}
                                 and message_id = 'ordinary-provider'`;
    const deduped = await accept({
      ...capture,
      operationId: 'capture-existing-provider-event',
      clientId: 'different-client-for-existing-provider-event',
      messageId: 'ordinary-provider',
    });
    expect(deduped?.result).toBe('already-present');
    const [after] = await owner!`select * from messages where org_id = ${orgId}
                                and message_id = 'ordinary-provider'`;
    expect(after).toEqual(before);
  }, 30_000);

  it('settles ordinary history and ignores routing updates without changing the captured row or queuing work', async () => {
    const protectedCapture = {
      ...capture,
      operationId: 'capture-protected-replay',
      clientId: 'protected-client',
      messageId: 'protected-provider',
    };
    const statsFilters = { channel: 'whatsapp', accountId };
    const syncStatsBefore = await getMessageIngestStats(orgId, statsFilters);
    expect((await accept(protectedCapture))?.result).toBe('stored');
    expect(await getMessageIngestStats(orgId, statsFilters)).toEqual(syncStatsBefore);
    const [before] = await owner!`
      select * from messages where org_id = ${orgId} and client_id = ${protectedCapture.clientId}
    `;

    enqueueConversationBrainChanges.mockClear();
    const replay: IngestRow = {
      ...protectedCapture,
      direction: 'inbound',
      channel: 'whatsapp',
      accountId,
      content: 'Later ordinary body',
      senderName: 'Later sender',
      senderHandle: null,
      isGroup: false,
      isBot: false,
      agentId: 'later-agent',
      sessionKey: 'later-session',
      success: true,
      error: null,
      metadata: {},
    };
    for (const clientId of [replay.clientId, 'ordinary-different-client']) {
      await expect(
        insertMessagesDetailed(orgId, legacyGatewayId, [{ ...replay, clientId }]),
      ).resolves.toEqual({
        accepted: 1,
        acceptedClientIds: [clientId],
        effectEligibleClientIds: [],
        brainJobId: null,
      });
    }
    await applyRoutingPatches(orgId, [
      { clientId: protectedCapture.clientId, agentId: 'patch-agent', sessionKey: 'patch-session' },
    ]);

    const after = await owner!`
      select * from messages where org_id = ${orgId} and message_id = ${protectedCapture.messageId}
    `;
    expect(after).toHaveLength(1);
    expect(after[0]).toEqual(before);
    expect(enqueueConversationBrainChanges).not.toHaveBeenCalled();
  }, 30_000);

  it('accepts independently proven carriers with exact mapping receipts and a durable pending marker', async () => {
    const oldChatId = '77770000000009@lid';
    const history: WhatsAppS1Mapping = {
      operationId: 'mapping-history',
      messageId: 'history-provider',
      carrierClientId: 'history-client',
      source: 'history',
      oldChatId,
      phoneChatId: capture.chatId,
    };
    await expect(acceptMapping(history)).resolves.toBeNull();
    const [carrier] = await owner!`
      insert into messages
        (org_id, gateway_id, client_id, direction, channel, account_id, chat_id, message_id, content)
      values (${orgId}, ${legacyGatewayId}, ${history.carrierClientId}, 'inbound', 'whatsapp',
              ${accountId}, ${oldChatId}, ${history.messageId}, 'Synthetic history')
      returning id
    `;
    const before = await owner!`select * from messages where id = ${carrier.id}`;
    const expected = {
      ...scope,
      version: 1,
      channel: 'whatsapp',
      kind: 'mapping',
      result: 'evidence-stored',
      messageId: history.messageId,
      operationId: history.operationId,
    };
    await expect(acceptMapping(history)).resolves.toEqual(expected);
    await expect(acceptMapping(history)).resolves.toEqual(expected);
    await expect(acceptMapping({ ...history, phoneChatId: '+19995550109' })).resolves.toBeNull();
    await expect(
      acceptMapping({ ...history, operationId: 'wrong-direction', source: 'outbound' }),
    ).resolves.toBeNull();
    await expect(
      acceptMapping({ ...history, operationId: 'wrong-old-key', oldChatId: '77770000000007@lid' }),
    ).resolves.toBeNull();
    await expect(
      acceptMapping({
        ...history,
        carrierClientId: capture.clientId,
        operationId: capture.operationId,
      }),
    ).resolves.toBeNull();
    const pending = await owner!`
      select carrier_id, carrier_chat_id, phone_chat_id, processed_at
      from whatsapp_s1_mapping_evidence where org_id = ${orgId}
    `;
    expect(pending).toEqual([
      {
        carrier_id: carrier.id,
        carrier_chat_id: oldChatId,
        phone_chat_id: capture.chatId,
        processed_at: null,
      },
    ]);
    expect(await owner!`select * from messages where id = ${carrier.id}`).toEqual(before);
  }, 30_000);

  it('returns independent exact receipts when protected text is incompatible with PostgreSQL', async () => {
    const wellFormed = {
      ...capture,
      operationId: 'mixed-text-valid',
      messageId: 'mixed-text-valid',
      clientId: 'mixed-text-valid',
      content: 'Synthetic text with a valid surrogate pair: 🙂',
    };
    const badContent = {
      ...wellFormed,
      operationId: 'mixed-text-bad-content',
      messageId: 'mixed-text-bad-content',
      clientId: 'mixed-text-bad-content',
      content: 'Invalid\u0000text',
    };
    const badName = {
      ...wellFormed,
      operationId: 'mixed-text-bad-name',
      messageId: 'mixed-text-bad-name',
      clientId: 'mixed-text-bad-name',
      senderName: 'Invalid\uD800name',
    };
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', apiRef);
    try {
      const request = new Request('http://localhost/api/messages/ingest', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${credential}`,
          'x-minion-ledger-protocol': 'whatsapp-s1',
        },
        body: JSON.stringify({
          s1: { version: 1, scope, capture: [badContent, wellFormed, badName] },
        }),
      });
      const response = await ingest({ request } as Parameters<typeof ingest>[0]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        s1Receipts: [
          {
            ...scope,
            version: 1,
            channel: 'whatsapp',
            kind: 'capture',
            result: 'stored',
            operationId: wellFormed.operationId,
            messageId: wellFormed.messageId,
          },
        ],
      });
      expect(
        await owner!`
        select message_id, content from messages
        where org_id = ${orgId} and client_id like 'mixed-text-%'
      `,
      ).toEqual([{ message_id: wellFormed.messageId, content: wellFormed.content }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps warm and cold CRM activity equal across repair and closed admission', async () => {
    const contactId = randomUUID();
    const mapping: WhatsAppS1Mapping = {
      operationId: 'warm-rollup',
      messageId: 'warm-rollup-1',
      carrierClientId: 'warm-rollup-1',
      source: 'history',
      oldChatId: '77770000000019@lid',
      phoneChatId: '+19995550119',
    };
    await owner!`insert into crm_contacts (id, org_id) values (${contactId}, ${orgId})`;
    await owner!`
      insert into crm_contact_identities (org_id, contact_id, channel, external_id)
      values (${orgId}, ${contactId}, 'whatsapp', ${mapping.oldChatId})
    `;
    const write = (n: number) => owner!`
      insert into messages
        (org_id, gateway_id, client_id, direction, channel, account_id, chat_id, message_id, occurred_at)
      values (${orgId}, ${gatewayId}, ${`warm-rollup-${n}`}, 'inbound', 'whatsapp',
              ${accountId}, ${mapping.oldChatId}, ${`warm-rollup-${n}`},
              '2026-12-01'::timestamptz + ${n}::int * interval '1 second')
    `;
    const warm = async () => {
      const [row] = await owner!`
        select to_jsonb(s) - array['updated_at', 'contact_id', 'org_id'] as counts
        from crm_contact_activity_stats s where org_id = ${orgId} and contact_id = ${contactId}
      `;
      return row.counts;
    };
    const assertParity = async (messageCount: number, outboundCount = 0) => {
      const before = await warm();
      expect(before).toMatchObject({
        message_count: messageCount,
        channels_used: messageCount ? 1 : 0,
        inbound_count: messageCount - outboundCount,
        outbound_count: outboundCount,
      });
      expect(
        await owner!`
        select message_count::int, inbound_count::int, outbound_count::int, channels_used::int,
               first_contact_at::text, last_contact_at::text
        from crm_contact_stats where org_id = ${orgId} and contact_id = ${contactId}
      `,
      ).toMatchObject(
        messageCount
          ? [
              {
                message_count: messageCount,
                channels_used: 1,
                inbound_count: messageCount - outboundCount,
                outbound_count: outboundCount,
              },
            ]
          : [],
      );
      await owner!`select crm_rebuild_contact_activity(array[${contactId}::uuid])`;
      expect(await warm()).toEqual(before);
    };
    await write(1);
    await write(2);
    await assertParity(2);
    expect((await acceptMapping(mapping))?.kind).toBe('mapping');
    await expect(repair(mapping)).resolves.toBe(2);
    await assertParity(2);
    await write(3);
    await assertParity(3);
    await owner!`
      update messages set direction = 'outbound', occurred_at = '2026-12-02'
      where org_id = ${orgId} and client_id = 'warm-rollup-1' and chat_id = ${mapping.phoneChatId}
    `;
    await assertParity(3, 1);
    await owner!`update whatsapp_s1_admission set open = false where active_api_ref = ${apiRef}`;
    try {
      await owner!`
        delete from messages
        where org_id = ${orgId} and client_id = 'warm-rollup-2' and chat_id = ${mapping.phoneChatId}
      `;
      await assertParity(2, 1);
    } finally {
      await owner!`update whatsapp_s1_admission set open = true where active_api_ref = ${apiRef}`;
    }
  });

  it('moves bounded history with the pinned CRM owner and pauses if ownership changes', async () => {
    const contactId = randomUUID();
    const mapping: WhatsAppS1Mapping = {
      operationId: 'partial-repair',
      messageId: 'partial-provider-1',
      carrierClientId: 'partial-client-1',
      source: 'history',
      oldChatId: '77770000000008@lid',
      phoneChatId: '+19995550108',
    };
    await owner!`insert into crm_contacts (id, org_id) values (${contactId}, ${orgId})`;
    await owner!`insert into crm_contact_identities (org_id, contact_id, channel, external_id)
                 values (${orgId}, ${contactId}, 'whatsapp', ${mapping.oldChatId})`;
    await owner!`
      insert into messages
        (org_id, gateway_id, client_id, direction, channel, account_id, chat_id, message_id, content)
      select ${orgId}, ${gatewayId}, 'partial-client-' || n, 'inbound', 'whatsapp',
             ${accountId}, ${mapping.oldChatId}, 'partial-provider-' || n, 'Synthetic repair'
      from generate_series(1, 27) n
    `;
    const before = await owner!`select * from messages where org_id = ${orgId}
                                 and account_id = ${accountId} and client_id like 'partial-client-%'
                                 order by id`;
    expect((await acceptMapping(mapping))?.kind).toBe('mapping');
    await expect(repair(mapping)).resolves.toBe(24);
    const after = await owner!`select * from messages where org_id = ${orgId}
                                and account_id = ${accountId} and client_id like 'partial-client-%'
                                order by id`;
    expect(after.map(({ chat_id: _chatId, ...row }) => row)).toEqual(
      before.map(({ chat_id: _chatId, ...row }) => row),
    );
    expect(after.filter((row) => row.chat_id === mapping.phoneChatId)).toHaveLength(24);
    const detailCount = async (id: string) => {
      const [stats] = await owner!`
        select count(*)::int as count from crm_contact_timeline where contact_id = ${id}
      `;
      return stats.count;
    };
    await expect(detailCount(contactId)).resolves.toBe(27);
    const [actions] = await owner!`
      select count(*)::int as count from messages_for_actions
      where org_id = ${orgId} and account_id = ${accountId} and chat_id = ${mapping.oldChatId}
    `;
    expect(actions.count).toBe(27);

    // The next detached invocation must use the original durable decision.
    // Adding an owner at the destination cannot give them the moved rows.
    const newContact = randomUUID();
    await owner!`insert into crm_contacts (id, org_id) values (${newContact}, ${orgId})`;
    await owner!`insert into crm_contact_identities (org_id, contact_id, channel, external_id)
                 values (${orgId}, ${newContact}, 'whatsapp', ${mapping.phoneChatId})`;
    vi.resetModules();
    const freshWorker = await import('./whatsapp-s1-repair');
    await expect(repair(mapping, freshWorker.advanceWhatsAppS1Repair)).resolves.toBe(0);
    await expect(detailCount(newContact)).resolves.toBe(0);
    await expect(detailCount(contactId)).resolves.toBe(27);
    const [decision] = await owner!`
      select status, rows_moved::int from whatsapp_s1_repair_decisions
      where org_id = ${orgId} and old_chat_id = ${mapping.oldChatId}
    `;
    expect(decision).toEqual({ status: 'paused', rows_moved: 24 });
  }, 30_000);

  it.each(['ensure', 'harvest', 'merge'] as const)(
    'fences repair against the actual CRM %s writer without delaying evidence acceptance',
    async (writer) => {
      const suffix = { ensure: '01', harvest: '02', merge: '03' }[writer];
      const mapping: WhatsAppS1Mapping = {
        operationId: `writer-${writer}`,
        carrierClientId: `writer-client-${writer}`,
        messageId: `writer-provider-${writer}`,
        source: 'history',
        oldChatId: `777700000001${suffix}@lid`,
        phoneChatId: `+199955511${suffix}`,
      };
      const survivor = randomUUID();
      const loser = randomUUID();
      const ctx = { db: getCoreDb(), tenantId: orgId };
      await owner!`
        insert into messages
          (org_id, gateway_id, client_id, direction, channel, account_id, chat_id,
            message_id, sender_id, content)
        values (${orgId}, ${gatewayId}, ${mapping.carrierClientId}, 'inbound', 'whatsapp',
                ${accountId}, ${mapping.oldChatId}, ${mapping.messageId},
                ${writer === 'harvest' ? mapping.phoneChatId : null}, 'Synthetic participant')
      `;
      if (writer === 'merge') {
        await owner!`
          insert into crm_contacts (id, org_id) values (${survivor}, ${orgId}), (${loser}, ${orgId})
        `;
        await owner!`
          insert into crm_contact_identities (contact_id, org_id, channel, external_id)
          values (${survivor}, ${orgId}, 'whatsapp', ${mapping.oldChatId}),
                 (${loser}, ${orgId}, 'whatsapp', ${mapping.phoneChatId})
        `;
      }
      const writerMutation = {
        ensure: () =>
          withOrgCore(ctx, (tx) =>
            ensureCrmContact(tx, orgId, { phone: mapping.phoneChatId, source: 'booking' }),
          ),
        harvest: () => syncContactsFromLedger(ctx),
        merge: () =>
          mergeContacts(ctx, survivor, [loser], undefined, {
            ownerId: null,
            canWriteSensitiveFields: true,
          }),
      }[writer];

      let pendingWriter: Promise<unknown> | undefined;
      try {
        await owner!.begin(async (barrier) => {
          await barrier`select lock_whatsapp_s1_crm_addresses(${orgId}, array[${mapping.phoneChatId}])`;
          pendingWriter = writerMutation();
          void pendingWriter.catch(() => undefined);
          await expect
            .poll(
              async () => {
                const [row] = await barrier`
              select count(*)::int as waiting from pg_locks held
              join pg_locks waiting using (locktype, classid, objid, objsubid, database)
              where held.pid = pg_backend_pid() and held.granted
                and held.locktype = 'advisory' and not waiting.granted
            `;
                return row.waiting;
              },
              { timeout: 5000 },
            )
            .toBe(1);
          const receipt = await acceptMapping(mapping);
          expect(receipt?.result).toBe('evidence-stored');
          await expect(acceptMapping(mapping)).resolves.toEqual(receipt);
          await expect(repair(mapping)).rejects.toMatchObject({ cause: { code: '55P03' } });
        });
      } finally {
        await pendingWriter;
      }
      await expect(repair(mapping)).resolves.toBe(1);
      const [carrier] = await owner!`
        select chat_id from messages where org_id = ${orgId} and client_id = ${mapping.carrierClientId}
      `;
      expect(carrier.chat_id).toBe(mapping.phoneChatId);
    },
    30_000,
  );

  it('defers conflicting CRM owners and leaves the history and live carrier at their original addresses', async () => {
    const historyContact = randomUUID();
    const liveContact = randomUUID();
    const old = '77770000000301@lid';
    const phone = '+19995550301';
    await owner!`
      insert into crm_contacts (id, org_id) values (${historyContact}, ${orgId}), (${liveContact}, ${orgId})
    `;
    await owner!`
      insert into crm_contact_identities (org_id, contact_id, channel, external_id)
      values (${orgId}, ${historyContact}, 'whatsapp', ${old}),
             (${orgId}, ${liveContact}, 'whatsapp', ${phone})
    `;
    const history = {
      operationId: 'deferred-history',
      messageId: 'deferred-history-provider',
      carrierClientId: 'deferred-history-client',
      source: 'history' as const,
      oldChatId: old,
      phoneChatId: phone,
    };
    await owner!`
      insert into messages (org_id, gateway_id, client_id, direction, channel, account_id, chat_id, message_id)
      values (${orgId}, ${gatewayId}, ${history.carrierClientId}, 'inbound', 'whatsapp',
        ${accountId}, ${old}, ${history.messageId})
    `;
    const live = {
      ...history,
      operationId: 'deferred-live',
      messageId: 'deferred-live-provider',
      carrierClientId: 'deferred-live-client',
      source: 'live' as const,
    };
    expect(
      (
        await accept({
          ...capture,
          operationId: 'deferred-capture',
          clientId: live.carrierClientId,
          messageId: live.messageId,
          chatId: phone,
          senderId: phone,
        })
      )?.result,
    ).toBe('stored');
    for (const carrier of [history, live]) {
      const receipt = await acceptMapping(carrier);
      expect(receipt?.result).toBe('evidence-stored');
      await expect(repair(carrier)).resolves.toBe(0);
      await expect(acceptMapping(carrier)).resolves.toEqual(receipt);
    }
    const timeline = await owner!`
      select contact_id, client_id from crm_contact_timeline
      where org_id = ${orgId} and contact_id in (${historyContact}, ${liveContact})
      order by client_id
    `;
    expect(timeline).toEqual([
      { contact_id: historyContact, client_id: history.carrierClientId },
      { contact_id: liveContact, client_id: live.carrierClientId },
    ]);
    const [decision] = await owner!`
      select status, rows_moved::int from whatsapp_s1_repair_decisions
      where org_id = ${orgId} and old_chat_id = ${old}
    `;
    expect(decision).toEqual({ status: 'deferred', rows_moved: 0 });
  }, 30_000);

  it('converges 1614 rows in bounded chunks while rejecting a competing destination', async () => {
    const mapping: WhatsAppS1Mapping = {
      operationId: 'large-mapping',
      messageId: 'large-provider-1',
      carrierClientId: 'large-client-1',
      source: 'history',
      oldChatId: '77770000000203@lid',
      phoneChatId: '+19995550203',
    };
    await owner!`
      insert into messages
        (org_id, gateway_id, client_id, direction, channel, account_id, chat_id, message_id, content)
      select ${orgId}, ${gatewayId}, 'large-client-' || n, 'inbound', 'whatsapp',
             ${accountId}, ${mapping.oldChatId}, 'large-provider-' || n, 'Synthetic bounded history'
      from generate_series(1, 1614) n
    `;
    await owner!`
      insert into messages
        (org_id, gateway_id, client_id, direction, channel, account_id, chat_id, message_id, content)
      values (${orgId}, ${gatewayId}, 'large-other-account', 'inbound', 'whatsapp',
             'fixture-other-account', ${mapping.oldChatId}, 'large-other-provider', 'Other account')
    `;
    expect((await acceptMapping(mapping))?.result).toBe('evidence-stored');
    let moved = await repair(mapping);
    expect(moved).toBe(24);
    const competitor = { ...mapping, operationId: 'large-competing', phoneChatId: '+19995550204' };
    expect((await acceptMapping(competitor))?.result).toBe('evidence-stored');
    await expect(repair(competitor)).resolves.toBe(0);
    for (let chunk = 1; chunk <= 68; chunk++) {
      const count = await repair(mapping);
      expect(count).toBeLessThanOrEqual(24);
      moved += count;
      if (count < 24) break;
    }
    expect(moved).toBe(1614);
    await expect(repair(mapping)).resolves.toBe(0);
    const [retained] = await owner!`
      select count(*) filter (where chat_id = ${mapping.phoneChatId} and account_id = ${accountId})::int as moved,
             count(*) filter (where chat_id = ${mapping.oldChatId} and account_id = 'fixture-other-account')::int as other
      from messages where org_id = ${orgId} and client_id like 'large-%'
    `;
    expect(retained).toEqual({ moved: 1614, other: 1 });
  }, 120_000);

  it('closes fresh admission on the retained floor while settling current exact receipts', async () => {
    const retained = {
      ...capture,
      operationId: 'floor-retained',
      clientId: 'floor-retained-client',
      messageId: 'floor-retained-provider',
    };
    const accepted = await accept(retained);
    expect(accepted?.result).toBe('stored');
    await owner!`update whatsapp_s1_admission set open = false where active_api_ref = ${apiRef}`;
    try {
      await expect(accept(retained)).resolves.toEqual(accepted);
      await expect(
        accept({
          ...retained,
          operationId: 'floor-fresh',
          clientId: 'floor-fresh',
          messageId: 'floor-fresh-provider',
        }),
      ).resolves.toBeNull();
      const [row] = await owner!`
        select whatsapp_s1_capture from messages where org_id = ${orgId} and client_id = ${retained.clientId}
      `;
      expect(row.whatsapp_s1_capture).toBe(true);
    } finally {
      await owner!`update whatsapp_s1_admission set open = true where active_api_ref = ${apiRef}`;
    }
  }, 30_000);

  it('rejects retired policy and excludes a current Receive-only member-mode account', async () => {
    await owner!`update channels set settings = '{"memberAgents":true}'::jsonb
                 where id = ${accountId}`;
    const operation = { ...capture, operationId: 'member-capture', messageId: 'member-event' };
    const work = vi.fn();
    await expect(withWhatsAppS1IngressScope(credential, scope, work)).resolves.toBeNull();
    expect(work).not.toHaveBeenCalled();

    await owner!`
      update whatsapp_s1_ingest_grants as authority
      set revision = 2, policy_revision = policy.revision
      from gateway_org_revision policy
      where authority.id = ${bindingId} and policy.gateway_id = ${gatewayId}
        and policy.org_id = ${orgId}
    `;
    const current = { ...scope, attemptRevision: '2' };
    await expect(
      withWhatsAppS1IngressScope(credential, current, async (_tx, binding) => binding.memberMode),
    ).resolves.toBe(true);
    await expect(accept(operation, current)).resolves.toBeNull();
    const [stored] = await owner!`select count(*)::int as count from messages
                                 where org_id = ${orgId} and message_id = 'member-event'`;
    expect(stored.count).toBe(0);

    await owner!`update whatsapp_s1_ingest_grants set revoked_at = clock_timestamp()
                 where id = ${bindingId}`;
    await expect(withWhatsAppS1IngressScope(credential, current, work)).resolves.toBeNull();
    expect(work).not.toHaveBeenCalled();
  }, 30_000);

  it('rolls back a protected operation if the independently verified lease expires before settlement', async () => {
    await owner!`
      update channels set settings = '{}'::jsonb where id = ${accountId}
    `;
    await owner!`
      update whatsapp_s1_ingest_grants as authority
      set revision = 3, policy_revision = policy.revision, revoked_at = null,
          expires_at = clock_timestamp() + interval '2 seconds'
      from gateway_org_revision policy
      where authority.id = ${bindingId}
        and policy.gateway_id = ${gatewayId} and policy.org_id = ${orgId}
    `;
    const operation = {
      ...capture,
      operationId: 'expiring-capture',
      clientId: 'expiring-client',
      messageId: 'expiring-event',
    };
    const receipt = await withWhatsAppS1IngressScope(
      credential,
      { ...scope, attemptRevision: '3' },
      async (tx, bound) => {
        const pending = await acceptWhatsAppS1Capture(tx, bound, operation);
        expect(pending?.result).toBe('stored');
        await tx.execute(sql`select pg_sleep(2.1)`);
        return pending;
      },
      apiRef,
    );
    expect(receipt).toBeNull();
    const [rows] = await owner!`
      select count(*)::int as count from messages
      where org_id = ${orgId} and message_id = ${operation.messageId}
    `;
    const [receipts] = await owner!`
      select count(*)::int as count from whatsapp_s1_ingest_receipts
      where org_id = ${orgId} and operation_id = ${operation.operationId}
    `;
    expect(rows.count).toBe(0);
    expect(receipts.count).toBe(0);
  }, 30_000);
});
