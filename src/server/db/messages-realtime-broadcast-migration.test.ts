import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { configureCache, createBackend } from '@minion-stack/cache';
import { drizzle } from 'drizzle-orm/pglite';
import type { SQL } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import type { CoreTx } from '$server/db/with-org-core';
import {
  insertMessagesInOwnedTransaction,
  type IngestRow,
} from '$server/services/messages.service';
import { GET } from '../../routes/api/messages/+server';

vi.mock('$server/db/pg-ledger-client', () => ({
  withOrg: (
    _orgId: string,
    load: (tx: {
      execute: (query: SQL) => Promise<unknown[]>;
      select: typeof sql.select;
    }) => Promise<unknown>,
  ) =>
    sql.transaction((tx) =>
      load({
        // The production postgres-js driver returns rows directly; PGlite wraps them.
        execute: async (query) => (await tx.execute(query)).rows,
        select: tx.select.bind(tx),
      }),
    ),
}));
vi.mock('$server/services/brain-corpus-jobs.service', () => ({
  enqueueConversationBrainChanges: vi.fn(),
}));

const org = '30000000-0000-4000-a000-000000000001';
const otherOrg = '30000000-0000-4000-a000-000000000002';
const member = '30000000-0000-4000-a000-000000000003';
const otherMember = '30000000-0000-4000-a000-000000000004';
const topic = `org:${org}:events`;

let db: PGlite;
let sql: ReturnType<typeof drizzle>;
beforeAll(async () => {
  db = new PGlite();
  sql = drizzle(db);
  // A fixture for the Realtime database boundary, not a socket emulator.
  // realtime.send queues the real trigger's output in the same transaction.
  await db.exec(`
    set time zone 'UTC';
    create schema auth;
    create schema realtime;
    create role anon;
    create role authenticated;
    create function auth.uid() returns uuid language sql stable
      as $$ select current_setting('fixture.member')::uuid $$;
    create function realtime.topic() returns text language sql stable
      as $$ select current_setting('fixture.topic') $$;
    create table public.organization_members (organization_id uuid, profile_id uuid);
    create table public.messages (
      id uuid primary key default gen_random_uuid(), client_id text not null, org_id text not null,
      gateway_id text, direction text not null, channel text not null, account_id text,
      chat_id text, is_group boolean, sender_id text, sender_name text, sender_handle text,
      is_bot boolean, content text, message_id text, agent_id text, session_key text,
      success boolean, error text, occurred_at timestamptz, created_at timestamptz default now(),
      metadata jsonb default '{}'::jsonb, unique (org_id, client_id)
    );
    create table realtime.messages (
      payload jsonb, event text, topic text, private boolean, extension text default 'broadcast'
    );
    alter table realtime.messages enable row level security;
    create function realtime.send(jsonb, text, text, boolean) returns void language sql
      as $$ insert into realtime.messages(payload, event, topic, private) values ($1, $2, $3, $4) $$;
    do $$ begin execute format('create table realtime.%I ()',
      'messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')); end $$;
    grant usage on schema auth, realtime to authenticated;
    grant select on realtime.messages, public.organization_members to authenticated;
  `);
  for (const name of [
    '20260725223000_messages_realtime_broadcast.sql',
    '20260913200000_security_hardening.sql',
  ]) {
    await db.exec(
      readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), 'utf8'),
    );
  }
  await db.query('insert into public.organization_members values ($1, $2), ($3, $4)', [
    org,
    member,
    otherOrg,
    otherMember,
  ]);
  configureCache({
    namespace: 'message-broadcast-fixture',
    backend: createBackend({ backend: 'memory' }),
  });
});

afterAll(async () => db?.close());

const base: IngestRow = {
  clientId: 'message-retry-fixture',
  direction: 'inbound',
  channel: 'whatsapp',
  accountId: 'account-fixture',
  chatId: 'chat-fixture',
  isGroup: false,
  senderId: null,
  senderName: 'Fixture sender',
  senderHandle: null,
  isBot: false,
  content: 'Fixture message body',
  messageId: null,
  agentId: null,
  sessionKey: null,
  success: true,
  error: null,
  occurredAt: Date.UTC(2026, 11, 8, 12),
  metadata: {},
};

function ingest(tx: unknown, row: IngestRow) {
  // The production insert seam uses the common Drizzle PostgreSQL transaction
  // operations (insert + nested savepoint), also supported by PGlite.
  return insertMessagesInOwnedTransaction(tx as CoreTx, org, null, [row]);
}

interface Broadcast {
  payload: Record<string, unknown>;
  event: string;
  topic: string;
  private: boolean;
}

async function receive(profile: string) {
  return db.transaction(async (tx) => {
    await tx.exec('set local role authenticated');
    await tx.query(
      "select set_config('fixture.member', $1, true), set_config('fixture.topic', $2, true)",
      [profile, topic],
    );
    return (
      await tx.query<Broadcast>(
        'select payload, event, topic, private from realtime.messages where topic = $1',
        [topic],
      )
    ).rows;
  });
}

function read(view: string, tenantId: string, fresh = false) {
  const url = new URL(`https://hub.fixture.invalid/api/messages?${view}`);
  return GET({
    url,
    request: new Request(url, { headers: fresh ? { 'cache-control': 'no-cache' } : {} }),
    locals: { tenantCtx: { tenantId } },
  } as Parameters<typeof GET>[0]);
}

describe('existing message Broadcast and authorized reads', () => {
  it('does not persist a rolled-back signal, emits once on insert and ignores a retry', async () => {
    await expect(
      sql.transaction(async (tx) => {
        await ingest(tx, base);
        throw new Error('abort synthetic insert');
      }),
    ).rejects.toThrow('abort synthetic insert');
    expect(await receive(member)).toEqual([]);
    expect((await db.query('select id from public.messages')).rows).toEqual([]);

    await sql.transaction((tx) => ingest(tx, base));
    await sql.transaction((tx) => ingest(tx, { ...base, success: false }));
    const ledger = await db.query<{ id: string }>(
      'select id from public.messages where client_id = $1',
      [base.clientId],
    );
    expect(ledger.rows).toHaveLength(1);
    expect(await receive(member)).toEqual([
      {
        payload: {
          version: 1,
          id: ledger.rows[0].id,
          clientId: base.clientId,
          channel: base.channel,
          accountId: base.accountId,
          chatId: base.chatId,
          direction: base.direction,
          occurredAt: '2026-12-08T12:00:00+00:00',
        },
        event: 'message.committed',
        topic,
        private: true,
      },
    ]);
    expect(await receive(otherMember)).toEqual([]);
  });

  it('reads committed rows before cache invalidation, while keeping the same organization scope', async () => {
    const list = 'view=conversations&limit=17';
    const thread = 'view=thread&channel=whatsapp&chatId=chat-fixture&limit=17';
    const priorList = await (await read(list, org)).json();
    const priorThread = await (await read(thread, org)).json();
    await sql.transaction((tx) =>
      ingest(tx, {
        ...base,
        clientId: 'cache-race-fixture',
        content: 'Fresh committed body',
        occurredAt: Date.UTC(2026, 11, 8, 13),
      }),
    );

    expect(await (await read(list, org)).json()).toEqual(priorList);
    expect(await (await read(thread, org)).json()).toEqual(priorThread);
    expect(await (await read(list, org, true)).json()).toEqual({
      conversations: [expect.objectContaining({ content: 'Fresh committed body' })],
    });
    expect(await (await read(thread, org, true)).json()).toEqual({
      messages: expect.arrayContaining([
        expect.objectContaining({
          clientId: 'cache-race-fixture',
          content: 'Fresh committed body',
        }),
      ]),
    });
    expect(await (await read(list, otherOrg, true)).json()).toEqual({ conversations: [] });
    expect(await (await read(thread, otherOrg, true)).json()).toEqual({ messages: [] });
  });
});
