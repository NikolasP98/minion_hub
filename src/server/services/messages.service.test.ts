import { describe, it, expect, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Spec 168 SC-02b: capture the dock's SQL and cache keys without a database.
const capture = vi.hoisted(() => ({ queries: [] as string[], keys: [] as string[] }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => ({ execute: async () => [] }) }));
vi.mock('$server/db/pg-ledger-client', () => {
  const dialect = new PgDialect();
  const builderDb = drizzle.mock();
  const record = (text: string) => capture.queries.push(text.replace(/\s+/g, ' ').trim());
  const wrap = (builder: Record<string, unknown>): unknown =>
    new Proxy(builder, {
      get(target, prop) {
        if (prop === 'then') {
          record((target as unknown as { toSQL(): { sql: string } }).toSQL().sql);
          return (resolve: (v: unknown[]) => void) => resolve([]);
        }
        const value = target[prop as string];
        return typeof value === 'function'
          ? (...args: unknown[]) =>
              wrap((value as (...a: unknown[]) => Record<string, unknown>).apply(target, args))
          : value;
      },
    });
  const tx = {
    execute: async (query: SQL) => {
      record(dialect.sqlToQuery(query).sql);
      return [];
    },
    select: (...args: Parameters<typeof builderDb.select>) =>
      wrap(builderDb.select(...args) as unknown as Record<string, unknown>),
  };
  return { withOrg: (_org: string, fn: (t: typeof tx) => unknown) => fn(tx) };
});
vi.mock('@minion-stack/cache', async (load) => ({
  ...(await load<typeof import('@minion-stack/cache')>()),
  cached: (key: string, _opts: unknown, loader: () => unknown) => {
    capture.keys.push(key);
    return loader();
  },
}));

import {
  MESSAGE_CONFLICT_TARGET,
  acceptedIngestRows,
  insertMessagesInOwnedTransaction,
  listRecentConversations,
  listThreadMessages,
  toInsertValues,
  toTimestampMs,
  type IngestRow,
} from './messages.service';

const base: IngestRow = {
  clientId: 'c1',
  direction: 'inbound',
  channel: 'telegram',
  accountId: 'a1',
  chatId: 'chat1',
  isGroup: true,
  senderId: 's1',
  senderName: 'Alice',
  senderHandle: 'alice',
  isBot: false,
  content: 'hi',
  messageId: 'm1',
  agentId: null,
  sessionKey: null,
  success: null,
  error: null,
  occurredAt: 1700000000000,
  metadata: { x: 1 },
};

function sqlError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

describe('toInsertValues', () => {
  it('stamps org_id + gateway_id and converts occurredAt to Date', () => {
    const v = toInsertValues(base, 'orgA', 'srv-1');
    expect(v.orgId).toBe('orgA');
    expect(v.gatewayId).toBe('srv-1');
    expect(v.occurredAt).toBeInstanceOf(Date);
    expect(v.occurredAt?.getTime()).toBe(1700000000000);
    expect(v.metadata).toEqual({ x: 1 });
    expect(v.clientId).toBe('c1');
  });

  it('handles null occurredAt', () => {
    const v = toInsertValues({ ...base, occurredAt: null as unknown as number }, 'orgA', null);
    expect(v.occurredAt).toBeNull();
    expect(v.gatewayId).toBeNull();
  });
});

describe('message ingest idempotency', () => {
  it('scopes client IDs to the organization', () => {
    expect(MESSAGE_CONFLICT_TARGET.map((column) => column.name)).toEqual(['org_id', 'client_id']);
  });

  it('queues brain work only for rows that survived poison-row fallback', () => {
    const rejected = { ...base, clientId: 'bad', chatId: 'bad-chat' };
    expect(acceptedIngestRows([base, rejected], ['c1'])).toEqual([base]);
  });

  it('uses nested savepoints so one poison row does not abort the owned outer transaction', async () => {
    const rejected = { ...base, clientId: 'bad', chatId: 'bad-chat' };
    let transactionCall = 0;
    const transaction = vi.fn(async (operation: (savepoint: unknown) => Promise<unknown>) => {
      transactionCall++;
      if (transactionCall === 1) throw sqlError('23514', 'sensitive bulk constraint detail');
      const savepoint = {
        insert: () => ({
          values: (value: { clientId: string }) => ({
            onConflictDoUpdate: async () => {
              if (value.clientId === 'bad') throw sqlError('22001', 'sensitive poison row detail');
            },
          }),
        }),
      };
      return operation(savepoint);
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        insertMessagesInOwnedTransaction({ transaction } as never, 'orgA', 'srv-1', [
          base,
          rejected,
        ]),
      ).resolves.toEqual({ accepted: 1, acceptedClientIds: ['c1'] });
      expect(transaction).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(warning.mock.calls)).not.toContain('sensitive');
    } finally {
      warning.mockRestore();
    }
  });

  it('rethrows a transient bulk failure without attempting row fallback', async () => {
    const transient = sqlError('40001', 'serialization failure');
    const transaction = vi.fn(async () => {
      throw transient;
    });

    await expect(
      insertMessagesInOwnedTransaction({ transaction } as never, 'orgA', 'srv-1', [base]),
    ).rejects.toBe(transient);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it('rethrows a transient row failure so the owned outer transaction cannot commit siblings', async () => {
    const second = { ...base, clientId: 'c2', chatId: 'chat2' };
    const transient = sqlError('57014', 'statement timeout');
    let transactionCall = 0;
    const transaction = vi.fn(async (operation: (savepoint: unknown) => Promise<unknown>) => {
      transactionCall++;
      if (transactionCall === 1) throw sqlError('23514', 'bulk constraint');
      if (transactionCall === 3) throw transient;
      return operation({
        insert: () => ({
          values: () => ({ onConflictDoUpdate: async () => undefined }),
        }),
      });
    });

    await expect(
      insertMessagesInOwnedTransaction({ transaction } as never, 'orgA', 'srv-1', [base, second]),
    ).rejects.toBe(transient);
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it('does not open a savepoint for an empty owned message batch', async () => {
    const transaction = vi.fn();
    await expect(
      insertMessagesInOwnedTransaction({ transaction } as never, 'orgA', null, []),
    ).resolves.toEqual({ accepted: 0, acceptedClientIds: [] });
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('toTimestampMs', () => {
  it('normalizes Date, ISO text, and numeric driver values', () => {
    const timestamp = 1_784_611_440_671;
    expect(toTimestampMs(new Date(timestamp))).toBe(timestamp);
    expect(toTimestampMs(new Date(timestamp).toISOString())).toBe(timestamp);
    expect(toTimestampMs(timestamp)).toBe(timestamp);
    expect(toTimestampMs(String(timestamp))).toBe(timestamp);
  });

  it('returns null for nullish and invalid values', () => {
    expect(toTimestampMs(null)).toBeNull();
    expect(toTimestampMs('not-a-date')).toBeNull();
    expect(toTimestampMs(new Date('invalid'))).toBeNull();
  });
});

describe('dock reads are unchanged by spec 168 (SC-02b)', () => {
  it('puts the excluded channels inside the thread page query and keys the ledger cache by the set', async () => {
    capture.queries.length = 0;
    capture.keys.length = 0;
    await listRecentConversations('org-1', 25, 25, { excludeChannels: ['whatsapp'] });
    await listRecentConversations('org-1', 25, 25, { excludeChannels: ['instagram', 'whatsapp'] });
    await listRecentConversations('org-1', 25, 25, { excludeChannels: ['whatsapp', 'instagram'] });
    expect(capture.queries.every((query) => /channel not in.*group by.*limit/.test(query))).toBe(
      true,
    );
    expect(capture.keys[0]).not.toEqual(capture.keys[1]);
    expect(capture.keys[1]).toEqual(capture.keys[2]);
  });
  it('the conversation list SQL and cache key are byte-identical', async () => {
    capture.queries.length = 0;
    capture.keys.length = 0;
    await listRecentConversations('org-1', 25, 0);
    expect(capture.keys).toMatchInlineSnapshot(`
      [
        "hub:v1:omnichat-convos:t=org-1:n=25:o=0",
      ]
    `);
    expect(capture.queries).toMatchInlineSnapshot(`
      [
        "with threads as ( select channel, chat_id, max(occurred_at) as last_at from messages where org_id = $1 and chat_id is not null group by channel, chat_id order by max(occurred_at) desc nulls last limit $2 offset $3 ) select t.channel, t.chat_id, t.last_at as occurred_at, l.account_id, l.is_group, l.direction, l.content, n.sender_name, n.sender_handle from threads t left join lateral ( -- Last message WITH text: media/attachment rows are stored with empty -- content (IG polling can't fetch them), useless as a snippet. select account_id, is_group, direction, content from messages m where m.org_id = $4 and m.channel = t.channel and m.chat_id = t.chat_id and m.content is not null and m.content <> '' order by m.occurred_at desc nulls last limit 1 ) l on true left join lateral ( select sender_name, sender_handle from messages m where m.org_id = $5 and m.channel = t.channel and m.chat_id = t.chat_id and m.direction = 'inbound' and m.sender_name is not null order by m.occurred_at desc nulls last limit 1 ) n on true order by t.last_at desc nulls last",
      ]
    `);
  });

  it('the thread SQL and cache key are byte-identical', async () => {
    capture.queries.length = 0;
    capture.keys.length = 0;
    await listThreadMessages('org-1', 'whatsapp', '+51900000001', 60);
    expect(capture.keys).toMatchInlineSnapshot(`
      [
        "hub:v1:omnichat-thread:t=org-1:c=whatsapp:id=+51900000001:n=60",
      ]
    `);
    expect(capture.queries).toMatchInlineSnapshot(`
      [
        "select "id", "client_id", "org_id", "gateway_id", "direction", "channel", "account_id", "chat_id", "is_group", "sender_id", "sender_name", "sender_handle", "is_bot", "content", "message_id", "agent_id", "session_key", "success", "error", "occurred_at", "created_at", "metadata" from "messages" where ("messages"."org_id" = $1 and "messages"."channel" = $2 and "messages"."chat_id" = $3) order by "messages"."occurred_at" desc limit $4",
      ]
    `);
  });
});
