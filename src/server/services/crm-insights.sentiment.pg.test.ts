import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `scoreSentimentBatch` against a real embedded PostgreSQL (PGlite): which
 * messages the backlog query selects. The model call is stubbed (the function
 * returns early without OPENROUTER_API_KEY) and scores every chat-day 0.5.
 * Times are relative to the database's now(), day-aligned in UTC.
 */

const mocks = vi.hoisted(() => ({ generateObject: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: { OPENROUTER_API_KEY: 'test-key' } }));
vi.mock('ai', () => ({ generateObject: mocks.generateObject }));
vi.mock('$server/llm', () => ({ getOpenRouterModel: () => 'test-model' }));
vi.mock('@minion-stack/cache', () => ({
  cached: vi.fn(),
  keys: { hub: vi.fn() },
  tags: { tenantDomain: vi.fn(() => []) },
}));

const client = new PGlite();
const orm = drizzle(client);
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (scope: { tenantId: string }, fn: (tx: unknown) => unknown) => {
    await client.query(`select set_config('app.current_org_id', $1, false)`, [scope.tenantId]);
    // Production's postgres-js driver returns rows from `execute`; PGlite wraps them.
    return fn({
      execute: async (q: Parameters<typeof orm.execute>[0]) => (await orm.execute(q)).rows,
    });
  },
}));

import { scoreSentimentBatch } from './crm-insights.service';

const ORG = 'org-sentiment';
const OTHER_ORG = 'org-other';

beforeAll(async () => {
  await client.exec(`
    set timezone = 'UTC';
    create table messages (
      id uuid primary key, org_id text not null, chat_id text not null,
      direction text not null, is_bot boolean, content text,
      occurred_at timestamptz, created_at timestamptz not null default now(),
      whatsapp_s1_capture boolean not null default false
    );
    create view messages_for_actions as select * from messages where not whatsapp_s1_capture;
    create table crm_message_sentiment (
      org_id text not null, message_id uuid not null, score real, label text, model text,
      primary key (org_id, message_id)
    );
  `);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec('truncate messages, crm_message_sentiment');
  mocks.generateObject.mockReset();
  mocks.generateObject.mockImplementation(async ({ prompt }: { prompt: string }) => ({
    object: [...prompt.matchAll(/^(\d+)\. /gm)].map((m) => ({ i: Number(m[1]), score: 0.5 })),
  }));
});

let seq = 0;
/** One inbound customer message `at` (a SQL expression over now()). */
async function message(
  at: string,
  opts: { chat?: string; org?: string; captured?: boolean } = {},
): Promise<string> {
  seq++;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  await client.query(
    `insert into messages (id, org_id, chat_id, direction, is_bot, content, occurred_at, whatsapp_s1_capture)
     values ($1, $2, $3, 'inbound', false, $4, ${at}, $5)`,
    [
      id,
      opts.org ?? ORG,
      opts.chat ?? 'chat-a',
      opts.captured ? 'capture-only sentinel' : `texto ${seq}`,
      opts.captured ?? false,
    ],
  );
  return id;
}

const DAY0 = `date_trunc('day', now())`;
const CUTOFF = `${DAY0} - interval '90 days'`;

async function scoredIds(): Promise<string[]> {
  const { rows } = await client.query<{ message_id: string }>(
    'select message_id::text from crm_message_sentiment order by 1',
  );
  return rows.map((r) => r.message_id);
}

describe('scoreSentimentBatch backlog window (real SQL)', () => {
  it('scores only messages from the last 90 days, counted from the start of today', async () => {
    const today = await message(`${DAY0} + interval '1 minute'`);
    const firstDay = await message(`${CUTOFF} + interval '30 minutes'`);
    await message(`${CUTOFF} - interval '1 minute'`);
    await message(`${DAY0} - interval '200 days'`);

    await scoreSentimentBatch({ tenantId: ORG } as never, { cap: 50 });

    expect(await scoredIds()).toEqual([today, firstDay].sort());
  });

  it('keeps a chat-day whole: every message of a selected day is scored together', async () => {
    const morning = await message(`${CUTOFF} + interval '1 hour'`);
    const evening = await message(`${CUTOFF} + interval '23 hours'`);

    const result = await scoreSentimentBatch({ tenantId: ORG } as never, { cap: 50 });

    expect(result.scored).toBe(2);
    expect(await scoredIds()).toEqual([morning, evening].sort());
    expect(mocks.generateObject).toHaveBeenCalledTimes(1);
  });

  it('still picks the newest chat-days first when the cap is reached', async () => {
    await message(`${DAY0} - interval '10 days'`, { chat: 'old' });
    const newest = await message(`${DAY0} - interval '1 day'`, { chat: 'new' });

    await scoreSentimentBatch({ tenantId: ORG } as never, { cap: 1 });

    expect(await scoredIds()).toEqual([newest]);
  });

  it('ignores capture-only days and leaves a capture out of the same ordinary chat-day', async () => {
    const ordinary = await message(`${DAY0} - interval '1 day'`);
    await message(`${DAY0} - interval '1 day' + interval '1 hour'`, { captured: true });
    await message(`${DAY0} + interval '1 minute'`, { chat: 'capture-only', captured: true });

    const result = await scoreSentimentBatch({ tenantId: ORG } as never, { cap: 1 });

    expect(result.scored).toBe(1);
    expect(await scoredIds()).toEqual([ordinary]);
    expect(mocks.generateObject).toHaveBeenCalledTimes(1);
    expect(mocks.generateObject.mock.calls[0][0].prompt).not.toContain('capture-only sentinel');
  });

  it('never selects another org’s messages', async () => {
    await message(`${DAY0} - interval '1 day'`, { org: OTHER_ORG });
    const own = await message(`${DAY0} - interval '1 day'`);

    await scoreSentimentBatch({ tenantId: ORG } as never, { cap: 50 });

    expect(await scoredIds()).toEqual([own]);
  });

  it('makes no model call when the window holds nothing unscored', async () => {
    await message(`${DAY0} - interval '200 days'`);

    const result = await scoreSentimentBatch({ tenantId: ORG } as never, { cap: 50 });

    expect(result).toEqual({ scored: 0, affectedDays: [] });
    expect(mocks.generateObject).not.toHaveBeenCalled();
  });
});
