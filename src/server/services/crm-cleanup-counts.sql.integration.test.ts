import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';

// Parity proof for the Hygiene tab (findDuplicates / findBlanks): the message
// count read from crm_contact_activity_stats must equal the count the previous
// code computed by joining the whole `messages` ledger, contact for contact.
const databaseUrl = testDatabaseUrl();

if (process.env.REQUIRE_CRM_ACTIVITY_ROLLUP_POSTGRES && !databaseUrl) {
  throw new Error(
    'REQUIRE_CRM_ACTIVITY_ROLLUP_POSTGRES is set but SUPABASE_DB_URL is empty — the CRM cleanup counts suite requires PostgreSQL.',
  );
}

const dialect = new PgDialect();
const client = databaseUrl
  ? postgres(databaseUrl, { max: 1, prepare: false, idle_timeout: 5, connect_timeout: 10 })
  : null;
const schema = `crm_cleanup_${process.pid}_${Math.random().toString(36).slice(2)}`;

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, fn: (tx: unknown) => unknown) =>
    fn({
      execute: async (statement: Parameters<typeof dialect.sqlToQuery>[0]) => {
        const query = dialect.sqlToQuery(statement);
        return client!.unsafe(query.sql, query.params as never[]);
      },
    }),
}));

import { findBlanks, findDuplicates } from './crm-cleanup.service';

const org = 'org-cleanup-a';
const otherOrg = 'org-cleanup-b';
const ctx = { tenantId: org } as never;
const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function migrationForTestSchema(): string[] {
  const source = readFileSync(
    new URL(
      '../../../supabase/migrations/20260825100000_crm_contact_activity_rollup.sql',
      import.meta.url,
    ),
    'utf8',
  );
  return source
    .replaceAll('public.', `"${schema}".`)
    .replaceAll('set search_path = public, pg_temp', `set search_path = "${schema}", pg_temp`)
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean)
    .filter(
      (statement) =>
        !/^grant\s/iu.test(statement) &&
        !/^alter table .* row level security/isu.test(statement) &&
        !/^drop policy/iu.test(statement) &&
        !/^create policy/iu.test(statement),
    );
}

/** The ledger count exactly as findDuplicates/findBlanks computed it before the change. */
async function ledgerCounts(): Promise<Map<string, number>> {
  const rows = await client!.unsafe<Array<{ id: string; n: number }>>(
    `with msgs as (
       select ci.contact_id, count(*) n
       from crm_contact_identities ci
       join messages m on m.org_id = ci.org_id and m.channel = ci.channel and m.chat_id = ci.external_id
       where m.is_bot is not true group by ci.contact_id
     )
     select c.id::text, coalesce(mm.n, 0)::int as n
     from crm_contacts c left join msgs mm on mm.contact_id = c.id
     where c.org_id = $1 and c.deleted_at is null`,
    [org],
  );
  return new Map(rows.map((r) => [r.id, r.n]));
}

async function message(
  clientId: string,
  orgId: string,
  channel: string,
  chat: string,
  bot = false,
) {
  await client!.unsafe(
    `insert into messages (client_id, org_id, channel, chat_id, direction, is_bot)
     values ($1, $2, $3, $4, 'inbound', $5)`,
    [clientId, orgId, channel, chat, bot],
  );
}

async function identity(orgId: string, contact: string, channel: string, chat: string) {
  await client!.unsafe(
    `insert into crm_contact_identities (org_id, contact_id, channel, external_id, handle)
     values ($1, $2, $3, $4, $4)`,
    [orgId, contact, channel, chat],
  );
}

describe.runIf(Boolean(databaseUrl))('Hygiene counts from crm_contact_activity_stats', () => {
  beforeAll(async () => {
    await client!.unsafe(`create schema "${schema}"`);
    await client!.unsafe(`set search_path to "${schema}"`);
    await client!.unsafe(`
      create table crm_contacts (
        id uuid primary key,
        org_id text not null,
        display_name text,
        owner_id uuid,
        custom_fields jsonb not null default '{}',
        deleted_at timestamptz
      );
      create table crm_contact_identities (
        id uuid primary key default gen_random_uuid(),
        org_id text not null,
        contact_id uuid not null references crm_contacts(id) on delete cascade,
        channel text not null,
        external_id text not null,
        handle text,
        unique (org_id, channel, external_id)
      );
      create table messages (
        id uuid primary key default gen_random_uuid(),
        client_id text not null unique,
        org_id text not null,
        channel text not null,
        chat_id text,
        direction text not null,
        is_bot boolean,
        occurred_at timestamptz,
        created_at timestamptz not null default now()
      );
    `);
    await client!.unsafe(
      `insert into crm_contacts (id, org_id, display_name, custom_fields, deleted_at) values
         ($1, $9, 'Ana Perez', '{"dni":"12345678","telefono":"12025550190","_journey":[{"label":"private"}]}', null),
         ($2, $9, 'Ana Pérez', '{"dni":"12345678"}', null),
         ($3, $9, '.', '{}', null),
         ($4, $9, 'x', '{}', null),
         ($5, $9, '', '{}', null),
         ($6, $9, '-', '{}', now()),
         ($7, $10, '.', '{}', null),
         ($8, $9, '?', '{}', null)`,
      [id(1), id(2), id(3), id(4), id(5), id(6), id(7), id(8), org, otherOrg],
    );

    // History that exists before the counts table: covered by its backfill.
    await identity(org, id(1), 'whatsapp', 'chat-ana');
    await message('pre-1', org, 'whatsapp', 'chat-ana');
    await message('pre-2', org, 'whatsapp', 'chat-ana');
    await message('pre-bot', org, 'whatsapp', 'chat-ana', true);
    await identity(org, id(3), 'whatsapp', 'chat-dot');
    await message('pre-3', org, 'whatsapp', 'chat-dot');
    // Same chat id in another org must count only there.
    await identity(otherOrg, id(7), 'whatsapp', 'chat-dot');
    await message('other-1', otherOrg, 'whatsapp', 'chat-dot');
    await message('other-2', otherOrg, 'whatsapp', 'chat-dot');

    for (const statement of migrationForTestSchema()) await client!.unsafe(statement);

    // History written after: covered by the triggers.
    await identity(org, id(4), 'whatsapp', 'chat-x');
    await identity(org, id(4), 'instagram', 'ig-x');
    await message('post-1', org, 'whatsapp', 'chat-x');
    await message('post-2', org, 'instagram', 'ig-x');
    await message('post-bot', org, 'instagram', 'ig-x', true);
    await message('post-3', org, 'whatsapp', 'chat-dot');
    // A message that arrives before its identity exists.
    await message('late-1', org, 'whatsapp', 'chat-q');
    await message('late-2', org, 'whatsapp', 'chat-q');
    await identity(org, id(8), 'whatsapp', 'chat-q');
    // A message no contact owns.
    await message('orphan', org, 'whatsapp', 'chat-nobody');
  }, 30_000);

  afterAll(async () => {
    if (!client) return;
    await client.unsafe(`drop schema if exists "${schema}" cascade`);
    await client.end({ timeout: 5 });
  });

  it('findBlanks returns the same contacts and message counts as the ledger join', async () => {
    const ledger = await ledgerCounts();
    const blanks = await findBlanks(ctx);
    const expected = [id(3), id(4), id(5), id(8)].map((c) => [c, ledger.get(c)]);
    expect(blanks.map((b) => [b.id, b.messages]).sort()).toEqual(expected.sort());
    // The fixture is not trivial: counts differ and include zero.
    expect(new Set(blanks.map((b) => b.messages))).toEqual(new Set([2, 0]));
  });

  it('projects identities and counts while Off without changing the underlying contacts', async () => {
    const off = await findBlanks(ctx, { hideWhatsApp: true });
    expect(off.find((row) => row.id === id(4))).toMatchObject({
      messages: 1,
      identities: [{ channel: 'instagram' }],
    });
    expect(off.find((row) => row.id === id(3))).toMatchObject({ messages: 0, identities: [] });
    const groups = await findDuplicates(ctx, { hideWhatsApp: true });
    const projected = groups[0].contacts.find((row) => row.id === id(1));
    expect(projected).toMatchObject({
      messages: 0,
      identities: [],
      customFields: { telefono: '12025550190' },
    });
    expect(projected?.customFields).not.toHaveProperty('_journey');
    const restored = await findDuplicates(ctx);
    expect(restored[0].contacts.find((row) => row.id === id(1))?.customFields).toHaveProperty(
      '_journey',
    );
    const on = await findBlanks(ctx);
    expect(on.find((row) => row.id === id(3))).toMatchObject({
      messages: 2,
      identities: [{ channel: 'whatsapp' }],
    });
  });

  it('findBlanks orders by message count, then contact id', async () => {
    const blanks = await findBlanks(ctx);
    expect(blanks.map((b) => b.id)).toEqual([id(3), id(4), id(8), id(5)]);
  });

  it('findDuplicates reports the ledger message count for every grouped contact', async () => {
    const ledger = await ledgerCounts();
    const groups = await findDuplicates(ctx);
    const grouped = groups.flatMap((g) => g.contacts.map((c) => [c.id, c.messages]));
    expect(grouped.length).toBeGreaterThan(0);
    for (const [contactId, messages] of grouped)
      expect(messages).toBe(ledger.get(contactId as string));
    expect(Object.fromEntries(grouped)).toMatchObject({ [id(1)]: 2, [id(2)]: 0 });
  });
});
