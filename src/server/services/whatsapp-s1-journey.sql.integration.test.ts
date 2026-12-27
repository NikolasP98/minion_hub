import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getCoreDb } from '$server/db/pg-client';
import { closePgPools } from '$server/db/pg-pool';
import { validateMarkedLoopbackPostgres } from '../../../scripts/qc/loopback-postgres';
import { analyzeJourney, contactJourney } from './crm-journey.service';

const { generateObject } = vi.hoisted(() => ({
  generateObject: vi.fn<
    (input: { prompt: string }) => Promise<{
      object: Array<{ label: string; at: string; detail: string }>;
    }>
  >(),
}));
vi.mock('ai', () => ({ generateObject }));
vi.mock('$server/llm', () => ({ getOpenRouterModel: (name: string) => name }));
vi.mock('./modules.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules.service')>()),
  bothEnabled: async () => false,
}));
vi.mock('$env/dynamic/private', () => ({
  env: {
    SUPABASE_DB_URL: process.env.HUB_TEST_DB_URL,
    OPENROUTER_API_KEY: 'fake-model-only',
    CRM_JOURNEY_MODEL: 'spec203-test-model',
  },
}));

const markerName =
  process.env.REQUIRE_QA_NATIVE_POSTGRES === '1'
    ? 'REQUIRE_QA_NATIVE_POSTGRES'
    : 'REQUIRE_WHATSAPP_S1_POSTGRES';
const marker = process.env[markerName];

describe.runIf(marker === '1')('WhatsApp Slice 1 Journey baseline on migrated PostgreSQL', () => {
  const org = randomUUID();
  const otherOrg = randomUUID();
  const contact = randomUUID();
  const otherContact = randomUUID();
  const chatId = '20300001@lid';
  const ordinaryText = 'Ordinary fixture asks for available times';
  const foreignText = 'Other tenant fixture does not belong to this Journey';
  let owner: ReturnType<typeof postgres> | undefined;
  let fixtureSeeded = false;

  beforeAll(async () => {
    const url = validateMarkedLoopbackPostgres(process.env.HUB_TEST_DB_URL, marker, markerName);
    owner = postgres(url.href, { max: 1, prepare: false, connect_timeout: 3 });
    const [database] = await owner<{ marker: string | null }[]>`
        select shobj_description(oid, 'pg_database') as marker
        from pg_database where datname = current_database()
      `;
    if (database?.marker !== 'minion-hub-qa:v1') {
      throw new Error('The S1 Journey fixture requires the QA bootstrap marker.');
    }
    await owner.begin(async (tx) => {
      await tx`
          insert into organizations (id, name)
          values (${org}, 'Test organisation A'), (${otherOrg}, 'Test organisation B')
        `;
      await tx`
          insert into crm_contacts (id, org_id, display_name, source)
          values (${contact}, ${org}, 'Test contact A', 'manual'),
                 (${otherContact}, ${otherOrg}, 'Test contact B', 'manual')
        `;
      await tx`
          insert into crm_contact_identities (org_id, contact_id, channel, external_id)
          values (${org}, ${contact}, 'whatsapp', ${chatId}),
                 (${otherOrg}, ${otherContact}, 'whatsapp', ${chatId})
        `;
      await tx`
          insert into messages (org_id, client_id, account_id, channel, chat_id, message_id,
                                direction, is_bot, content, occurred_at)
          values
            (${org}, 'spec203-journey', 'fixture-account-a', 'whatsapp', ${chatId},
             'spec203-event', 'inbound', false, ${ordinaryText}, '2026-10-02T13:00:00Z'),
            (${otherOrg}, 'spec203-journey', 'fixture-account-b', 'whatsapp', ${chatId},
             'spec203-event', 'inbound', false, ${foreignText}, '2026-10-01T13:00:00Z')
        `;
    });
    fixtureSeeded = true;
  });

  afterAll(async () => {
    try {
      if (owner && fixtureSeeded) {
        await owner.begin(async (tx) => {
          await tx`delete from messages where org_id in (${org}, ${otherOrg})`;
          await tx`delete from crm_contact_identities where org_id in (${org}, ${otherOrg})`;
          await tx`delete from crm_contacts where org_id in (${org}, ${otherOrg})`;
          await tx`delete from organizations where id in (${org}, ${otherOrg})`;
        });
      }
    } finally {
      await Promise.all([owner?.end({ timeout: 5 }), closePgPools()]);
    }
  });

  it('uses the ordinary transcript and its migrated first-contact event', async () => {
    generateObject.mockResolvedValue({
      object: [{ label: 'Asked about appointment', at: '2026-10-02', detail: 'availability' }],
    });
    const ctx = { db: getCoreDb(), tenantId: org };

    const result = await analyzeJourney(ctx, contact);

    expect(generateObject).toHaveBeenCalledExactlyOnceWith({
      model: 'spec203-test-model',
      output: 'array',
      schema: expect.anything(),
      temperature: 0.2,
      prompt: expect.stringContaining(
        `Known events (do NOT repeat these):\n- [2026-10-02] First contact\n\nConversation (oldest→newest):\n2026-10-02 CLIENT: ${ordinaryText}`,
      ),
    });
    expect(generateObject.mock.calls[0][0].prompt).not.toContain(foreignText);
    expect(result).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: 'Asked about appointment' })]),
    );
    const display = await contactJourney(ctx, contact);
    expect(display).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'first-contact',
          at: expect.stringContaining('2026-10-02'),
        }),
      ]),
    );
  }, 30_000);

  it('keeps the full Journey model input stable when the earliest visible event is a capture', async () => {
    generateObject.mockReset();
    generateObject.mockResolvedValue({
      object: [{ label: 'Asked about appointment', at: '2026-10-02', detail: 'availability' }],
    });
    await owner!`update crm_contacts set custom_fields = '{}'::jsonb where id = ${contact}`;
    const ctx = { db: getCoreDb(), tenantId: org };
    const first = await analyzeJourney(ctx, contact);
    expect(generateObject).toHaveBeenCalledTimes(1);
    const [ordinaryInput] = generateObject.mock.calls[0];

    await owner!.begin(async (tx) => {
      await tx`update crm_contacts set custom_fields = '{}'::jsonb where id = ${contact}`;
      await tx`
        insert into messages (org_id, client_id, account_id, channel, chat_id, message_id,
                              direction, is_bot, content, occurred_at, whatsapp_s1_capture)
        values (${org}, 'spec203-earliest-capture', 'fixture-account-a', 'whatsapp', ${chatId},
                'spec203-capture-event', 'inbound', false, 'Capture-only text',
                '2026-09-28T13:00:00Z', true)
      `;
    });
    generateObject.mockClear();

    const afterCapture = await analyzeJourney(ctx, contact);

    expect(generateObject).toHaveBeenCalledExactlyOnceWith(ordinaryInput);
    expect(afterCapture).toEqual(first);
    expect(await contactJourney(ctx, contact)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'first-contact',
          at: expect.stringContaining('2026-09-28'),
        }),
      ]),
    );
  }, 30_000);
});
