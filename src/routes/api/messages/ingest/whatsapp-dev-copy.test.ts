import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { IngestRow } from '$server/services/messages.service';

const ledger = new PGlite();
const db = drizzle(ledger);
vi.mock('$server/db/pg-ledger-client', () => ({
  withOrg: async (_org: string, op: Parameters<typeof db.transaction>[0]) => db.transaction(op),
}));
vi.mock('@minion-stack/cache', () => ({
  invalidateTags: vi.fn(),
  tags: { tenantDomain: () => [] },
}));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: vi.fn() }));
vi.mock('$server/services/brain-corpus-jobs.service', () => ({
  advanceBrainCorpusJobNow: vi.fn(),
  enqueueConversationBrainChanges: vi.fn().mockResolvedValue(null),
}));
vi.mock('$server/services/reminder-reply-trigger.service', () => ({
  handleInboundForReminders: vi.fn(),
}));

const { POST } = await import('./+server');
const orgId = '10000000-0000-4000-8000-000000000001';
const prod = '30000000-0000-4000-8000-000000000001';
const dev = '30000000-0000-4000-8000-000000000002';
const slot = 'dev-copy-80000000-0000-4000-8000-000000000001';

beforeAll(async () => {
  await ledger.exec(`
    create role anon; create role authenticated;
    create schema auth; create schema realtime;
    create table public.organization_members (profile_id uuid, organization_id uuid);
    create table realtime.messages (extension text);
    create table realtime.sent (payload jsonb, event_name text, topic text, private boolean);
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
    create function realtime.topic() returns text language sql as $$ select null::text $$;
    create function realtime.send(jsonb, text, text, boolean) returns void language sql
      as $$ insert into realtime.sent values ($1, $2, $3, $4) $$;
    create table public.messages (
      id uuid primary key default gen_random_uuid(),
      created_at timestamptz not null default now(),
      client_id text not null, org_id uuid not null, gateway_id uuid, direction text, channel text,
      account_id text, chat_id text, is_group boolean, sender_id text, sender_name text,
      sender_handle text, is_bot boolean, content text, message_id text, agent_id text,
      session_key text, success boolean, error text, occurred_at timestamptz, metadata jsonb,
      whatsapp_s1_capture boolean not null default false,
      unique (org_id, client_id)
    );
  `);
  await ledger.exec(
    readFileSync(
      new URL(
        '../../../../../supabase/migrations/20260725223000_messages_realtime_broadcast.sql',
        import.meta.url,
      ),
      'utf8',
    ),
  );
});

afterAll(() => ledger.close());

function ingest(serverId: string, accountId: string) {
  const row: IngestRow = {
    clientId: `whatsapp:${accountId}:provider-1`,
    direction: 'inbound',
    channel: 'whatsapp',
    accountId,
    chatId: '12025550124@s.whatsapp.net',
    isGroup: false,
    senderId: '12025550124@s.whatsapp.net',
    senderName: null,
    senderHandle: null,
    isBot: false,
    content: 'Synthetic shared inbound',
    messageId: 'provider-1',
    agentId: null,
    sessionKey: null,
    success: true,
    error: null,
    occurredAt: 1_700_000_000_000,
    metadata: {},
  };
  return POST({
    locals: { tenantCtx: { tenantId: orgId }, serverId },
    request: new Request('http://localhost/api/messages/ingest', {
      method: 'POST',
      body: JSON.stringify({ rows: [row] }),
    }),
  } as never);
}

it('stores one production row and emits one private commit signal after Dev delivery and production retries', async () => {
  for (const request of [
    () => ingest(dev, slot),
    () => ingest(prod, 'primary'),
    () => ingest(prod, 'primary'),
  ]) {
    expect(await (await request()).json()).toMatchObject({ accepted: 1 });
  }
  expect(
    (await ledger.query('select gateway_id, account_id, message_id from messages')).rows,
  ).toEqual([{ gateway_id: prod, account_id: 'primary', message_id: 'provider-1' }]);
  expect((await ledger.query('select * from realtime.sent')).rows).toEqual([
    {
      payload: expect.objectContaining({ accountId: 'primary', direction: 'inbound' }),
      event_name: 'message.committed',
      topic: `org:${orgId}:events`,
      private: true,
    },
  ]);
});
