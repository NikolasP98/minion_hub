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
import { buildCapabilities, resolveMemberRoleKeys } from '$server/services/rbac.service';
import { runWithRequestCapabilities } from '$server/auth/effective-authority';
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
// The WhatsApp switch (spec 168) is its own read; these cases keep it on.
vi.mock('$server/services/whatsapp-switch.service', () => ({ hiddenChannelsFor: async () => [] }));
vi.mock('$server/services/brain-corpus-jobs.service', () => ({
  enqueueConversationBrainChanges: vi.fn(),
}));

const org = '30000000-0000-4000-a000-000000000001';
const otherOrg = '30000000-0000-4000-a000-000000000002';
const member = '30000000-0000-4000-a000-000000000003';
const otherMember = '30000000-0000-4000-a000-000000000004';
const noCrmMember = '30000000-0000-4000-a000-000000000005';
const parityMember = '30000000-0000-4000-a000-000000000006';
const topicFor = (orgId: string, profileId: string) => `org:${orgId}:crm-messages:v1:${profileId}`;
const topic = topicFor(org, member);

const hubSchema = `
    create role anon;
    create role authenticated;
    create role service_role;
    create table public.organization_members (organization_id uuid, profile_id uuid, role text);
    create table public.organizations (
      id uuid primary key, status text default 'active', role_model text default 'legacy',
      default_role_key text
    );
    create table public.profiles (
      id uuid primary key, role text default 'user', deletion_pending boolean default false
    );
    create table public.member_roles (org_id uuid, profile_id uuid, role_key text);
    create table public.org_roles (org_id text, key text);
    create table public.permission_rules (
      org_id uuid, role_key text, module text, can_view boolean,
      unique (org_id, role_key, module)
    );
    create table public.messages (
      id uuid primary key default gen_random_uuid(), client_id text not null, org_id text not null,
      gateway_id text, direction text not null, channel text not null, account_id text,
      chat_id text, is_group boolean, sender_id text, sender_name text, sender_handle text,
      is_bot boolean, content text, message_id text, agent_id text, session_key text,
      success boolean, error text, occurred_at timestamptz, created_at timestamptz default now(),
      metadata jsonb default '{}'::jsonb, unique (org_id, client_id)
    );
`;

const permissionMigration = '20261209120000_crm_message_broadcast.sql';
const realtimeHardening = '20260913200000_security_hardening.sql';
const migration = (name: string) =>
  readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), 'utf8');

let db: PGlite;
let sql: ReturnType<typeof drizzle>;
beforeAll(async () => {
  db = new PGlite();
  sql = drizzle(db);
  await db.exec(hubSchema);
  // A fixture for the Realtime database boundary, not a socket emulator.
  // realtime.send queues the real trigger's output in the same transaction.
  await db.exec(`
    set time zone 'UTC';
    create schema auth;
    create schema realtime;
    create function auth.uid() returns uuid language sql stable
      as $$ select current_setting('fixture.member')::uuid $$;
    create function realtime.topic() returns text language sql stable
      as $$ select current_setting('fixture.topic') $$;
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
    realtimeHardening,
    permissionMigration,
  ]) {
    await db.exec(migration(name));
  }
  await db.query('insert into public.organizations(id) values ($1), ($2)', [org, otherOrg]);
  await db.query('insert into public.profiles(id) values ($1), ($2), ($3), ($4)', [
    member,
    otherMember,
    noCrmMember,
    parityMember,
  ]);
  await db.query(
    "insert into public.organization_members values ($1, $2, 'member'), ($3, $4, 'member'), ($1, $5, 'member')",
    [org, member, otherOrg, otherMember, noCrmMember],
  );
  await db.query(
    "insert into public.member_roles values ($1, $2, 'staff'), ($1, $3, 'custom-no-crm')",
    [org, member, noCrmMember],
  );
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

async function receive(profile: string, requestedTopic = topic) {
  return db.transaction(async (tx) => {
    await tx.exec('set local role authenticated');
    await tx.query(
      "select set_config('fixture.member', $1, true), set_config('fixture.topic', $2, true)",
      [profile, requestedTopic],
    );
    return (
      await tx.query<Broadcast>(
        'select payload, event, topic, private from realtime.messages where topic = $1',
        [requestedTopic],
      )
    ).rows;
  });
}

function read(view: string, tenantId: string, fresh = false, profile: string | null = member) {
  const url = new URL(`https://hub.fixture.invalid/api/messages?${view}`);
  const locals = {
    tenantCtx: { tenantId },
    user: profile ? { role: 'user', supabaseId: profile } : undefined,
  };
  const handle = () =>
    GET({
      url,
      request: new Request(url, { headers: fresh ? { 'cache-control': 'no-cache' } : {} }),
      locals,
    } as Parameters<typeof GET>[0]);
  if (!profile) return handle();
  const capabilities = buildCapabilities(
    [profile === noCrmMember ? 'custom-no-crm' : 'viewer'],
    [],
  );
  return runWithRequestCapabilities({ orgId: tenantId, profileId: profile, capabilities }, handle);
}

const queued = async () =>
  (await db.query<Broadcast>('select payload, event, topic, private from realtime.messages')).rows;
const hint = (topic: string) => ({ payload: {}, event: 'message.committed', topic, private: true });

describe('CRM message Broadcast and authorized reads', () => {
  it.each(['no realtime schema', 'realtime schema without messages'])(
    'applies the migration and accepts a committed insert with %s',
    async (fixture) => {
      const disposable = new PGlite();
      try {
        await disposable.exec(hubSchema);
        // The QA baseline restores the legacy function as supabase_admin.
        // The runner owns public.messages but does not own that function.
        await disposable.exec(migration(realtimeHardening));
        await disposable.exec(`
          create role baseline_owner;
          create role migration_writer;
          grant usage, create on schema public to baseline_owner, migration_writer;
          alter function public.hub_broadcast_message_committed() owner to baseline_owner;
          create trigger messages_realtime_broadcast after insert on public.messages
          for each row execute function public.hub_broadcast_message_committed();
          alter table public.messages owner to migration_writer;
        `);
        if (fixture === 'realtime schema without messages') {
          await disposable.exec(
            'create schema realtime; grant usage on schema realtime to migration_writer',
          );
        }
        await disposable.exec('set role migration_writer');
        await disposable.exec(migration(permissionMigration));
        const { rows } = await disposable.query(`
          select proname
          from pg_trigger join pg_proc on tgfoid = pg_proc.oid
          where tgrelid = 'public.messages'::regclass and tgname = 'messages_realtime_broadcast'
        `);
        expect(rows).toEqual([{ proname: 'hub_broadcast_crm_message_committed' }]);
        await drizzle(disposable).transaction((tx) => ingest(tx, base));
        expect((await disposable.query('select client_id from public.messages')).rows).toEqual([
          { client_id: base.clientId },
        ]);
      } finally {
        await disposable.close();
      }
    },
  );

  it('installs the CRM policy when Realtime exists without the legacy policy', async () => {
    const disposable = new PGlite();
    try {
      await disposable.exec(hubSchema);
      await disposable.exec(`
        create schema realtime;
        create table realtime.messages (extension text);
        alter table realtime.messages enable row level security;
      `);
      await disposable.exec(migration(permissionMigration));
      const { rows } = await disposable.query(`
        select policyname, cmd, roles::text
        from pg_policies
        where schemaname = 'realtime' and tablename = 'messages'
      `);
      expect(rows).toEqual([
        {
          policyname: 'crm_readers_receive_hub_message_broadcasts',
          cmd: 'SELECT',
          roles: '{authenticated}',
        },
      ]);
    } finally {
      await disposable.close();
    }
  });

  it('rolls back the signal and emits one private, ID-free event for a committed insert and retry', async () => {
    await expect(
      sql.transaction(async (tx) => {
        await ingest(tx, base);
        throw new Error('abort synthetic insert');
      }),
    ).rejects.toThrow('abort synthetic insert');
    expect(await queued()).toEqual([]);
    expect((await db.query('select id from public.messages')).rows).toEqual([]);

    await sql.transaction((tx) => ingest(tx, base));
    await sql.transaction((tx) => ingest(tx, { ...base, success: false }));
    const ledger = await db.query('select id from public.messages where client_id = $1', [
      base.clientId,
    ]);
    expect(ledger.rows).toHaveLength(1);
    expect(await queued()).toEqual([hint(topic)]);
    expect(await receive(member)).toEqual([hint(topic)]);
    expect(await receive(otherMember)).toEqual([]);
    expect(await receive(noCrmMember)).toEqual([]);
    expect(await receive(noCrmMember, topicFor(org, noCrmMember))).toEqual([]);
    expect(await receive(member, `org:${org}:events`)).toEqual([]);
  });

  it('returns 403 on every exact GET view without CRM permission and 401 without a session', async () => {
    for (const view of [
      '',
      'view=conversations',
      'view=thread&channel=whatsapp&chatId=chat-fixture',
    ]) {
      await expect(read(view, org, true, noCrmMember)).rejects.toMatchObject({ status: 403 });
    }
    await expect(read('view=conversations', org, false, null)).rejects.toMatchObject({
      status: 401,
    });
  });

  it('stops publishing to an already admitted topic after its CRM access is revoked', async () => {
    const before = await queued();
    expect(before).toContainEqual(hint(topic));
    await db.query("insert into public.permission_rules values ($1, 'staff', 'crm', false)", [org]);
    try {
      await sql.transaction((tx) => ingest(tx, { ...base, clientId: 'after-revoke' }));
      // Inspect the producer queue as its owner, not behind the updated receive policy.
      expect(await queued()).toEqual(before);
      expect(await receive(member)).toEqual([]);
    } finally {
      await db.query(
        "delete from public.permission_rules where org_id = $1 and role_key = 'staff'",
        [org],
      );
    }
  });

  it('agrees with the canonical role resolver for defaults, overrides and organization-local assignments', async () => {
    const cases = [
      ...['owner', 'admin', 'manager', 'staff', 'viewer'].map((role) => ({
        model: 'legacy',
        roles: [role],
        rules: [],
      })),
      { model: 'legacy', roles: [], rules: [] },
      { model: 'legacy', roles: ['staff'], rules: [['staff', false]] },
      { model: 'legacy', roles: ['staff', 'viewer'], rules: [['staff', false]] },
      { model: 'legacy', roles: ['custom-no-crm'], rules: [] },
      {
        model: 'organization',
        roles: ['owner', 'custom-other-org'],
        rules: [['custom-other-org', true]],
      },
      { model: 'organization', roles: ['custom-local'], rules: [['custom-local', true]] },
    ] as const;
    await db.query("insert into public.organization_members values ($1, $2, 'member')", [
      org,
      parityMember,
    ]);
    await db.query("insert into public.org_roles values ($1, 'custom-local')", [org]);
    try {
      for (const entry of cases) {
        await db.query(
          "update public.organizations set role_model = $2, default_role_key = 'custom-local' where id = $1",
          [org, entry.model],
        );
        await db.query('delete from member_roles where org_id = $1 and profile_id = $2', [
          org,
          parityMember,
        ]);
        await db.query('delete from permission_rules where org_id = $1', [org]);
        for (const role of entry.roles)
          await db.query('insert into member_roles values ($1, $2, $3)', [org, parityMember, role]);
        for (const [key, view] of entry.rules)
          await db.query("insert into permission_rules values ($1, $2, 'crm', $3)", [
            org,
            key,
            view,
          ]);

        const roles = resolveMemberRoleKeys(
          entry.roles,
          'member',
          entry.model as 'legacy' | 'organization',
          ['custom-local'],
        );
        const expected = buildCapabilities(
          roles,
          entry.rules.map(([role_key, can_view]) => ({
            role_key,
            module: 'crm',
            can_view,
            can_create: false,
            can_edit: false,
            can_delete: false,
            can_export: false,
            can_manage: false,
            if_owner: false,
            field_level: 0,
          })),
        ).can('crm', 'view');
        const { rows } = await db.query(
          'select profile_id from public.hub_crm_message_recipients($1, $2)',
          [org, parityMember],
        );
        expect(rows.length > 0, JSON.stringify(entry)).toBe(expected);
      }
      await db.query("update public.profiles set role = 'admin' where id = $1", [parityMember]);
      expect(
        (
          await db.query('select profile_id from public.hub_crm_message_recipients($1, $2)', [
            org,
            parityMember,
          ])
        ).rows,
      ).toEqual([{ profile_id: parityMember }]);
      await db.query(
        'delete from organization_members where organization_id = $1 and profile_id = $2',
        [org, parityMember],
      );
      expect(
        (
          await db.query('select profile_id from public.hub_crm_message_recipients($1, $2)', [
            org,
            parityMember,
          ])
        ).rows,
      ).toEqual([]);
    } finally {
      await db.query('delete from member_roles where org_id = $1 and profile_id = $2', [
        org,
        parityMember,
      ]);
      await db.query('delete from permission_rules where org_id = $1', [org]);
      await db.query(
        "update public.organizations set role_model = 'legacy', default_role_key = null where id = $1",
        [org],
      );
    }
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

  it('sends one hint per allowed recipient for a multi-row, multi-org insert', async () => {
    const before = await queued();
    await db.query(
      `insert into public.messages (client_id, org_id, channel, direction) values
        ('bulk-a', $1, 'whatsapp', 'inbound'), ('bulk-a-2', $1, 'whatsapp', 'inbound'),
        ('bulk-b', $2, 'whatsapp', 'inbound')`,
      [org, otherOrg],
    );
    expect((await queued()).slice(before.length)).toEqual(
      expect.arrayContaining([hint(topic), hint(topicFor(otherOrg, otherMember))]),
    );
    expect(await queued()).toHaveLength(before.length + 2);
  });

  it('a late WhatsApp insert and a Telegram insert reach the viewer as the same ID-free hint (spec 201 review)', async () => {
    // An organisation with WhatsApp switched off still receives this hint; it names no
    // channel, account or chat, and every refetch it triggers is filtered on the server.
    const before = await queued();
    await db.query(
      `insert into public.messages (client_id, org_id, channel, direction, account_id, chat_id) values
        ('late-wa', $1, 'whatsapp', 'inbound', '12025550191', '+12025550192')`,
      [org],
    );
    await db.query(
      `insert into public.messages (client_id, org_id, channel, direction, account_id, chat_id) values
        ('late-tg', $1, 'telegram', 'inbound', 'qa-bot', 'qa-tg-chat')`,
      [org],
    );
    const sent = (await queued()).slice(before.length);
    expect(sent).toEqual([hint(topic), hint(topic)]);
    expect(JSON.stringify(sent)).not.toMatch(
      /whatsapp|telegram|12025550191|12025550192|qa-tg-chat/,
    );
    expect(await receive(member, `org:${org}:events`)).toEqual([]);
  });

  it('does not grant a direct audience-list function to authenticated users', async () => {
    const { rows } = await db.query(
      `select has_function_privilege(
         'authenticated', 'public.hub_crm_message_recipients(uuid,uuid)', 'EXECUTE'
       ) as allowed`,
    );
    expect(rows).toEqual([{ allowed: false }]);
  });
});
