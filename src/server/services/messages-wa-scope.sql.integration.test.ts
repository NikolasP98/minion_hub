import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { applyHubMigration } from '../../../scripts/db-migrate-core';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  openOperatorNativeChild,
  type OperatorNativeChild,
} from '$server/test-utils/operator-native-child';

/**
 * Spec 168 S1, FR-02: the WhatsApp page's scoped reads against the real `messages`
 * schema, and the 250 ms list budget (SC-02c) on 120,000 rows about 2 KB wide with
 * the existing indexes only. The organisation's rows are every sixth heap row among
 * 720,000, the rest belonging to five other organisations (review M2: production is
 * about 749,000 interleaved rows). Two more accounts of the organisation sit in a second
 * interleaved block, so the list is also measured with `account_id = any(...)` over three
 * accounts. The index the budget needs comes from the real migration file, applied before
 * the load (as in production, where rows arrive with the index in place).
 */
const INDEX_MIGRATION = new URL(
  '../../../supabase/migrations/20261212130000_messages_org_wa_account_chat_idx.sql',
  import.meta.url,
);
const INDEX_NAME = 'messages_org_wa_account_chat_idx';
let requestDb: postgres.Sql;
let lastQuery: { text: string; params: unknown[] } | null = null;

vi.mock('$server/db/pg-pool', async (load) => ({
  ...(await load<typeof import('$server/db/pg-pool')>()),
  getPgClient: () => requestDb,
  getRlsPgClient: () => requestDb,
}));

import { listScopedWhatsAppConversations, listScopedWhatsAppThread } from './messages.service';

const org = randomUUID();
const gw1 = randomUUID();
const srv1 = 'legacy-server-one';
const gw2 = randomUUID();
const srv2 = 'legacy-server-two';
const account = '51900000663';
const accountB = '51900000664';
const accountC = '51900000665';

const BULK = 120_000;
/** Rows per extra account (B and C), interleaved like the bulk block. */
const EXTRA = 10_000;
/** Every sixth heap row is this organisation's; the other five belong to other organisations. */
const INTERLEAVE = 6;
const others = Array.from({ length: INTERLEAVE - 1 }, () => randomUUID());
const CHATS = 2_000;
/** Newer than every bulk row, so any leak would sort to the top of the first page. */
const ONLY_ON_GW2 = '+51911111111';
const NULL_GATEWAY = '+51922222222';
const BOTH_FORMS = '+51933333333';

const scope1 = { gatewayId: gw1, serverId: srv1, accounts: [account] };
const scope2 = { gatewayId: gw2, serverId: srv2, accounts: [account] };
const scopeThree = { gatewayId: gw1, serverId: srv1, accounts: [account, accountB, accountC] };

let fixture: OperatorNativeChild;

describe('WhatsApp page scope against PostgreSQL', () => {
  beforeAll(async () => {
    fixture = await openOperatorNativeChild('wa');
    const owner = fixture.owner;
    // The migration exactly as the deploy runs it: one transaction (its `set local` needs one).
    const migration = readFileSync(INDEX_MIGRATION, 'utf8');
    await owner.begin((tx) => tx.unsafe(migration));
    // Bulk load only: the insert triggers (contact rollup, realtime) are not under test here.
    await owner.unsafe('alter table messages disable trigger user');
    // 50 md5 strings per row: about 1.6 KB of random hex that compression cannot shrink,
    // so each heap tuple stays inline at about 2 KB, like production (1.6 GB / 749,000 rows).
    await owner`
      insert into messages (client_id, org_id, gateway_id, direction, channel, account_id, chat_id,
        is_group, sender_id, sender_name, is_bot, content, occurred_at, metadata)
      select case when i % ${INTERLEAVE} = 0 then 'bulk-' || j else 'other-' || i end,
        case i % ${INTERLEAVE} when 0 then ${org} when 1 then ${others[0]} when 2 then ${others[1]}
          when 3 then ${others[2]} when 4 then ${others[3]} else ${others[4]} end,
        case when j % 2 = 0 then ${gw1} else ${srv1} end,
        case when j % 3 = 0 then 'outbound' else 'inbound' end, 'whatsapp',
        case when i % ${INTERLEAVE} = 0 then ${account} else '5190000' || (i % ${INTERLEAVE}) end,
        '+519' || lpad((j % ${CHATS})::text, 8, '0'), false, 'peer-' || (j % ${CHATS}),
        'Fixture peer', false,
        (select string_agg(md5(random()::text || i::text || g::text), '') from generate_series(1, 50) g),
        now() - interval '1 day' - make_interval(secs => j), jsonb_build_object('n', i)
      from generate_series(1, ${BULK * INTERLEAVE}) i, lateral (select (i + ${INTERLEAVE} - 1) / ${INTERLEAVE} as j) jj`;
    // Accounts B and C: the organisation's every sixth heap row again, alternating B and C.
    await owner`
      insert into messages (client_id, org_id, gateway_id, direction, channel, account_id, chat_id,
        is_group, sender_id, sender_name, is_bot, content, occurred_at, metadata)
      select case when i % ${INTERLEAVE} = 0 then 'multi-' || j else 'other2-' || i end,
        case i % ${INTERLEAVE} when 0 then ${org} when 1 then ${others[0]} when 2 then ${others[1]}
          when 3 then ${others[2]} when 4 then ${others[3]} else ${others[4]} end,
        case when j % 2 = 0 then ${gw1} else ${srv1} end,
        case when j % 3 = 0 then 'outbound' else 'inbound' end, 'whatsapp',
        case when i % ${INTERLEAVE} <> 0 then '5190000' || (i % ${INTERLEAVE})
          when j % 2 = 0 then ${accountB} else ${accountC} end,
        '+518' || lpad((j % ${CHATS})::text, 8, '0'), false, 'peer-' || (j % ${CHATS}),
        'Fixture peer', false,
        (select string_agg(md5(random()::text || i::text || g::text), '') from generate_series(1, 50) g),
        now() - interval '1 day' - make_interval(secs => j), jsonb_build_object('n', i)
      from generate_series(1, ${2 * EXTRA * INTERLEAVE}) i, lateral (select (i + ${INTERLEAVE} - 1) / ${INTERLEAVE} as j) jj`;
    await owner`
      insert into messages (client_id, org_id, gateway_id, direction, channel, account_id, chat_id,
        is_group, content, occurred_at)
      select 'gw2-' || i, ${org}, case when i % 2 = 0 then ${gw2} else ${srv2} end, 'inbound',
        'whatsapp', ${account}, '+519' || lpad((i % 100)::text, 8, '0'), false,
        md5(i::text), now() - interval '2 days' - make_interval(secs => i)
      from generate_series(1, 5000) i`;
    await owner`
      insert into messages (client_id, org_id, gateway_id, direction, channel, account_id, chat_id,
        is_group, content, occurred_at, metadata)
      values
        ('only-gw2', ${org}, ${gw2}, 'inbound', 'whatsapp', ${account}, ${ONLY_ON_GW2}, false, 'gw2 only', now() - interval '1 minute', '{}'),
        ('null-gw', ${org}, null, 'outbound', 'whatsapp', ${account}, ${NULL_GATEWAY}, false, 'mirror', now() - interval '2 minutes', '{}'),
        ('null-account', ${org}, ${gw1}, 'inbound', 'whatsapp', null, '+51944444444', false, 'no account', now() - interval '3 minutes', '{}'),
        ('claim-pending', ${org}, ${gw1}, 'outbound', 'whatsapp', ${account}, null, false, 'not sent yet', now() - interval '4 minutes', '{"sendState":"pending","chatId":"+51955555555"}'),
        ('both-uuid', ${org}, ${gw1}, 'inbound', 'whatsapp', ${account}, ${BOTH_FORMS}, false, 'via ingest', now() - interval '6 minutes', '{}'),
        ('both-server', ${org}, ${srv1}, 'outbound', 'whatsapp', ${account}, ${BOTH_FORMS}, false, 'via page', now() - interval '5 minutes', '{"sendState":"unknown"}')`;
    await owner`
      insert into messages (client_id, org_id, gateway_id, direction, channel, account_id, chat_id,
        is_group, content, occurred_at)
      select 'group-' || i, ${org}, ${gw1}, 'inbound', 'whatsapp', ${account},
        'grp-' || (i % 10) || '@g.us', true, 'group text', now() - make_interval(secs => i)
      from generate_series(1, 500) i`;
    await owner.unsafe('alter table messages enable trigger user');
    await owner.unsafe('vacuum analyze messages');
    requestDb = postgres(fixture.url.href, {
      max: 1,
      prepare: false,
      onnotice: () => undefined,
      debug: (_connection, query, parameters) => {
        if (/with threads as/.test(query)) lastQuery = { text: query, params: parameters };
      },
    });
  }, 1_200_000);

  afterAll(async () => {
    await requestDb?.end({ timeout: 3 });
    await fixture?.close();
  });

  it('a same-name index with another definition, on another relation or under another schema is judged by the public catalog entry only', async () => {
    // The real runner: one transaction per file, ledger insert only after the body succeeds.
    const owner = fixture.owner;
    const body = readFileSync(INDEX_MIGRATION, 'utf8');
    const name = 'messages_org_wa_account_chat_idx';
    await owner.unsafe(`create schema wa_idx_ledger;
      create table wa_idx_ledger.hub_migrations (version text primary key)`);
    const run = (version: string) =>
      applyHubMigration(owner, { version, body, ledgerSchema: 'wa_idx_ledger' });
    const recorded = async () =>
      (await owner<{ version: string }[]>`select version from wa_idx_ledger.hub_migrations`).map(
        (r) => r.version,
      );
    const refused = /not the expected ready and valid index/;
    // Keep the real index (renamed, still on public.messages) so nothing rebuilds 845k rows.
    await owner.unsafe(`alter index public.${name} rename to wa_idx_keep`);
    try {
      await owner.unsafe(`create index ${name} on public.messages (org_id) where false`);
      await expect(run('wrong-definition')).rejects.toThrow(refused);
      await owner.unsafe(`drop index public.${name}`);

      await owner.unsafe(`create table public.wa_idx_other (org_id text);
        create index ${name} on public.wa_idx_other (org_id)`);
      await expect(run('other-relation')).rejects.toThrow(refused);
      await owner.unsafe('drop table public.wa_idx_other');

      await owner.unsafe(`create table public.${name} (x int)`);
      await expect(run('same-name-table')).rejects.toThrow(refused);
      await owner.unsafe(`drop table public.${name}`);

      // An exact copy under another schema never stands in for the public one.
      await owner.unsafe(`create schema wa_idx_shadow;
        create table wa_idx_shadow.messages (org_id text, channel text, account_id text,
          chat_id text, gateway_id text, occurred_at timestamptz, is_group boolean);
        create index ${name} on wa_idx_shadow.messages (org_id, channel, account_id, chat_id)
          include (gateway_id, occurred_at) where chat_id is not null and is_group is not true;
        create index ${name} on public.messages (org_id) where false`);
      await expect(run('other-schema')).rejects.toThrow(refused);
      await owner.unsafe(`drop index public.${name}; drop schema wa_idx_shadow cascade`);
      expect(await recorded()).toEqual([]);
    } finally {
      await owner.unsafe(`drop index if exists public.${name}`);
      await owner.unsafe(`alter index public.wa_idx_keep rename to ${name}`);
    }
    // The exact prebuilt index (as the production concurrent pre-build leaves it) passes.
    await expect(run('exact-prebuilt')).resolves.toBe(true);
    expect(await recorded()).toEqual(['exact-prebuilt']);
    await owner.unsafe('drop schema wa_idx_ledger cascade');
  });

  it('the fixture rows are about 2 KB wide', async () => {
    const [row] = await fixture.owner<{ avg: number }[]>`
      select avg(pg_column_size(m.*))::int as avg from messages m
      where m.org_id = ${org} and m.client_id like 'bulk-%'`;
    console.info(`[spec 168 budget] average bulk row width: ${row.avg} bytes`);
    expect(row.avg).toBeGreaterThanOrEqual(1700);
    expect(row.avg).toBeLessThanOrEqual(2100);
  });

  it('one account under two gateways shows each gateway only in its own scope (SC-02a)', async () => {
    const one = await listScopedWhatsAppConversations(org, scope1, 100, 0, { fresh: true });
    const two = await listScopedWhatsAppConversations(org, scope2, 100, 0, { fresh: true });
    expect(one.map((c) => c.chatId)).not.toContain(ONLY_ON_GW2);
    expect(two[0].chatId).toBe(ONLY_ON_GW2);
    expect(
      await listScopedWhatsAppThread(org, scope1, account, ONLY_ON_GW2, 60, { fresh: true }),
    ).toEqual([]);
    const gw2Thread = await listScopedWhatsAppThread(org, scope2, account, ONLY_ON_GW2, 60, {
      fresh: true,
    });
    expect(gw2Thread.map((m) => m.clientId)).toEqual(['only-gw2']);
    // A chat present on both gateways carries only that gateway's rows in each thread.
    const shared = '+51900000001';
    const sharedOne = await listScopedWhatsAppThread(org, scope1, account, shared, 200, {
      fresh: true,
    });
    const sharedTwo = await listScopedWhatsAppThread(org, scope2, account, shared, 200, {
      fresh: true,
    });
    expect(sharedOne.every((m) => m.clientId.startsWith('bulk-'))).toBe(true);
    expect(sharedTwo.length).toBeGreaterThan(0);
    expect(sharedTwo.every((m) => m.clientId.startsWith('gw2-'))).toBe(true);
  });

  it('groups, null-gateway, null-account and unfinalized claim rows never reach the list or thread', async () => {
    const page = await listScopedWhatsAppConversations(org, scope1, 100, 0, { fresh: true });
    const chats = page.map((c) => c.chatId);
    expect(chats.some((c) => c.endsWith('@g.us'))).toBe(false);
    expect(chats).not.toContain(NULL_GATEWAY);
    expect(chats).not.toContain('+51944444444');
    expect(chats).not.toContain('+51955555555');
    expect(page.every((c) => c.accountId === account)).toBe(true);
    expect(
      await listScopedWhatsAppThread(org, scope1, account, NULL_GATEWAY, 60, { fresh: true }),
    ).toEqual([]);
    expect(
      await listScopedWhatsAppThread(org, scope1, account, '+51955555555', 60, { fresh: true }),
    ).toEqual([]);
    expect(
      await listScopedWhatsAppConversations(org, { ...scope1, accounts: [] }, 25, 0, {
        fresh: true,
      }),
    ).toEqual([]);
  });

  it('one thread is not split between the two stamped gateway forms', async () => {
    const page = await listScopedWhatsAppConversations(org, scope1, 25, 0, { fresh: true });
    expect(page[0]).toMatchObject({
      chatId: BOTH_FORMS,
      accountId: account,
      direction: 'outbound',
      content: 'via page',
      sendState: 'unknown',
    });
    expect(page.filter((c) => c.chatId === BOTH_FORMS)).toHaveLength(1);
    const thread = await listScopedWhatsAppThread(org, scope1, account, BOTH_FORMS, 60, {
      fresh: true,
    });
    expect(thread.map((m) => [m.clientId, m.sendState])).toEqual([
      ['both-server', 'unknown'],
      ['both-uuid', null],
    ]);
  });

  /** Five timed runs after one warm-up, median of five; then the plan and a serial pass. */
  async function measure(scope: typeof scope1, label: string) {
    lastQuery = null;
    await listScopedWhatsAppConversations(org, scope, 25, 0, { fresh: true });
    const runs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const page = await listScopedWhatsAppConversations(org, scope, 25, 0, { fresh: true });
      runs.push(performance.now() - t0);
      expect(page).toHaveLength(25);
    }
    const median = [...runs].sort((a, b) => a - b)[2];
    console.info(
      `[spec 168 budget] ${label} runs ms: ${runs.map((r) => r.toFixed(1)).join(', ')}; median ${median.toFixed(1)}`,
    );
    expect(lastQuery).not.toBeNull();
    const plan = await requestDb.begin(async (tx) => {
      await tx.unsafe('set local role app_ledger');
      await tx`select set_config('app.current_org_id', ${org}, true)`;
      return tx.unsafe(
        `explain (analyze, buffers) ${lastQuery!.text}`,
        lastQuery!.params as postgres.ParameterOrJSON<never>[],
      );
    });
    const planText = plan.map((r) => (r as Record<string, string>)['QUERY PLAN']).join('\n');
    console.info(`[spec 168 budget] ${label} plan:\n${planText}`);
    // Informational (review M2): the same list with parallel workers off, so the report can
    // say how much of the margin comes from CI parallelism. One connection, so the session
    // setting reaches the read's transaction.
    await requestDb.unsafe('set max_parallel_workers_per_gather = 0');
    const serial: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      await listScopedWhatsAppConversations(org, scope, 25, 0, { fresh: true });
      serial.push(performance.now() - t0);
    }
    await requestDb.unsafe('reset max_parallel_workers_per_gather');
    console.info(
      `[spec 168 budget] ${label} no parallel workers, runs ms: ${serial.map((r) => r.toFixed(1)).join(', ')}; median ${[...serial].sort((a, b) => a - b)[2].toFixed(1)}`,
    );
    return { median, planText };
  }

  it('the scoped list stays within 250 ms on 120,000 rows (SC-02c)', async () => {
    const { median, planText } = await measure(scope1, 'one account,');
    const [{ total }] = await fixture.owner<{ total: number }[]>`
      select count(*)::int as total from messages`;
    console.info(`[spec 168 budget] heap rows: ${total} (organisation bulk ${BULK})`);
    expect(planText).toMatch(new RegExp(`Index (Only )?Scan using ${INDEX_NAME} on messages`));
    expect(median).toBeLessThanOrEqual(250);
  });

  it('the scoped list over three accounts (account_id = any) stays within 250 ms (SC-02c)', async () => {
    const page = await listScopedWhatsAppConversations(org, scopeThree, 100, 0, { fresh: true });
    expect(new Set(page.map((c) => c.accountId))).toEqual(new Set([account, accountB, accountC]));
    const { median, planText } = await measure(scopeThree, 'three accounts,');
    expect(planText).toMatch(/account_id = ANY/);
    expect(planText).toMatch(new RegExp(`Index (Only )?Scan using ${INDEX_NAME} on messages`));
    expect(median).toBeLessThanOrEqual(250);
  });
});
