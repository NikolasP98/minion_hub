import { readFileSync } from 'node:fs';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const databaseUrl = testDatabaseUrl();

if (process.env.REQUIRE_CRM_ACTIVITY_ROLLUP_POSTGRES && !databaseUrl) {
  throw new Error(
    'REQUIRE_CRM_ACTIVITY_ROLLUP_POSTGRES is set but SUPABASE_DB_URL is empty — the inbox thread suite requires PostgreSQL.',
  );
}

const client = databaseUrl
  ? postgres(databaseUrl, { max: 1, prepare: false, idle_timeout: 5, connect_timeout: 10 })
  : null;
const schema = `crm_threads_${process.pid}_${Math.random().toString(36).slice(2)}`;

function migrationForTestSchema(): string[] {
  const source = readFileSync(
    new URL('../../../supabase/migrations/20261217130000_crm_chat_threads.sql', import.meta.url),
    'utf8',
  );
  return source
    .replaceAll('public.', `"${schema}".`)
    .replaceAll('set search_path = public, pg_temp', `set search_path = "${schema}", pg_temp`)
    .split('--> statement-breakpoint')
    .map((statement) => statement.replace(/^(\s*--[^\n]*\n)+/u, '').trim())
    .filter(Boolean)
    .filter(
      (statement) =>
        !/^(grant|revoke)\s/iu.test(statement) &&
        !/^alter table .* row level security/isu.test(statement) &&
        !/^(drop|create) policy/iu.test(statement),
    );
}

type Thread = Record<string, unknown>;
const columns = `org_id, channel, chat_id, last_at::text, message_count::int, text_message_id::text,
  direction, content, named_message_id::text, sender_name, last_outbound_at::text, unread_count::int`;
const threads = (org?: string) =>
  client!.unsafe<Thread[]>(
    `select ${columns} from crm_chat_threads ${org ? 'where org_id = $1' : ''}
     order by org_id, channel, chat_id`,
    org ? [org] : [],
  );

/** What a full rebuild from the ledger gives, without touching the live table. */
async function rebuilt(): Promise<Thread[]> {
  await client!.unsafe('begin');
  try {
    await client!.unsafe('delete from crm_chat_threads');
    for (const { org_id } of await client!.unsafe<{ org_id: string }[]>(
      'select distinct org_id from messages',
    )) {
      await client!.unsafe(
        `select crm_chat_threads_rebuild($1, array_agg(channel), array_agg(chat_id))
         from (select distinct channel, chat_id from messages where org_id = $1) k`,
        [org_id],
      );
    }
    return await threads();
  } finally {
    await client!.unsafe('rollback');
  }
}

async function insert(
  rows: Array<
    [org: string, chat: string, dir: string, at: string | null, content?: string, name?: string]
  >,
) {
  const values = rows
    .map(
      (_, i) =>
        `($${i * 6 + 1}, 'whatsapp', $${i * 6 + 2}, $${i * 6 + 3}, $${i * 6 + 4}::timestamptz, $${i * 6 + 5}, $${i * 6 + 6}, gen_random_uuid()::text)`,
    )
    .join(', ');
  await client!.unsafe(
    `insert into messages (org_id, channel, chat_id, direction, occurred_at, content, sender_name, client_id)
     values ${values}`,
    rows.flatMap(([org, chat, dir, at, content, name]) => [
      org,
      chat,
      dir,
      at,
      content ?? null,
      name ?? null,
    ]),
  );
}

describe.runIf(Boolean(databaseUrl))('crm_chat_threads migration', () => {
  beforeAll(async () => {
    await client!.unsafe(`create schema "${schema}"`);
    await client!.unsafe(`set search_path to "${schema}"`);
    await client!.unsafe(`
      create table messages (
        id uuid primary key default gen_random_uuid(),
        client_id text not null,
        org_id text not null,
        direction text not null,
        channel text not null,
        account_id text,
        chat_id text,
        is_group boolean,
        sender_name text,
        sender_handle text,
        is_bot boolean,
        content text,
        occurred_at timestamptz,
        created_at timestamptz not null default now()
      );
    `);
    // Existing ledger rows exercise the in-migration backfill (small ledger).
    await insert([
      ['org-a', 'c1', 'inbound', '2026-12-01T10:00:00Z', 'hola', 'Ana'],
      ['org-a', 'c1', 'outbound', '2026-12-01T10:05:00Z', 'buenos días'],
      ['org-a', 'c1', 'inbound', '2026-12-01T10:10:00Z', 'gracias', 'Ana P'],
      ['org-a', 'c1', 'inbound', '2026-12-01T10:11:00Z', ''],
      ['org-b', 'c1', 'inbound', '2026-12-01T09:00:00Z', 'org b only', 'Bea'],
    ]);
    for (const statement of migrationForTestSchema()) await client!.unsafe(statement);
  }, 30_000);

  afterAll(async () => {
    if (!client) return;
    await client.unsafe(`drop schema if exists "${schema}" cascade`);
    await client.end({ timeout: 5 });
  });

  it('backfills the existing ledger: last text, last inbound name, unread after our last reply, per org', async () => {
    expect(await threads('org-a')).toMatchObject([
      {
        chat_id: 'c1',
        message_count: 4,
        content: 'gracias', // the newest row is empty, so the preview keeps the last text
        direction: 'inbound',
        sender_name: 'Ana P',
        unread_count: 2,
      },
    ]);
    expect(await threads('org-b')).toMatchObject([
      { chat_id: 'c1', message_count: 1, content: 'org b only', unread_count: 1 },
    ]);
    const [state] = await client!.unsafe(
      'select backfilled_at is not null as done from crm_chat_threads_state',
    );
    expect(state.done).toBe(true);
  });

  it('keeps a batch insert with our reply in the middle equal to a full rebuild', async () => {
    await insert([
      ['org-a', 'c2', 'inbound', '2026-12-02T10:03:00Z', 'tercero'],
      ['org-a', 'c2', 'inbound', '2026-12-02T10:00:00Z', 'primero', 'Carlos'],
      ['org-a', 'c2', 'outbound', '2026-12-02T10:01:00Z', 'respuesta'],
      ['org-a', 'c2', 'inbound', '2026-12-02T10:02:00Z', 'segundo'],
      ['org-a', 'c2', 'inbound', null, 'sin fecha'],
      ['org-a', 'c1', 'outbound', '2026-12-02T11:00:00Z', 'listo'],
      ['org-b', 'c3', 'outbound', '2026-12-02T08:00:00Z', 'hola Bea'],
    ]);
    const live = await threads();
    expect(live).toEqual(await rebuilt());
    expect(live.find((t) => t.org_id === 'org-a' && t.chat_id === 'c2')).toMatchObject({
      content: 'tercero',
      unread_count: 2,
      sender_name: 'Carlos',
    });
    expect(live.find((t) => t.org_id === 'org-a' && t.chat_id === 'c1')).toMatchObject({
      content: 'listo',
      unread_count: 0,
    });
  });

  it('rebuilds a thread exactly when a message is edited, moved to another chat, or deleted', async () => {
    await client!.unsafe(
      `update messages set content = 'editado' where org_id = 'org-a' and content = 'tercero'`,
    );
    await client!.unsafe(
      `update messages set chat_id = 'c9' where org_id = 'org-a' and content = 'segundo'`,
    );
    await client!.unsafe(`delete from messages where org_id = 'org-b' and chat_id = 'c3'`);
    const live = await threads();
    expect(live).toEqual(await rebuilt());
    expect(live.some((t) => t.org_id === 'org-b' && t.chat_id === 'c3')).toBe(false);
    expect(live.find((t) => t.org_id === 'org-a' && t.chat_id === 'c9')).toMatchObject({
      message_count: 1,
      content: 'segundo',
    });
  });

  it('the batched backfill procedure rebuilds a wiped table and marks it ready', async () => {
    const before = await threads();
    await client!.unsafe('delete from crm_chat_threads');
    await client!.unsafe('update crm_chat_threads_state set backfilled_at = null');
    await client!.unsafe('call crm_chat_threads_backfill(1)').simple();
    expect(await threads()).toEqual(before);
    const [state] = await client!.unsafe(
      'select backfilled_at is not null as done from crm_chat_threads_state',
    );
    expect(state.done).toBe(true);
  });
});
