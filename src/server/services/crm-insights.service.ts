import { sql } from 'drizzle-orm';
import { generateObject } from 'ai';
import { z } from 'zod';
import { env } from '$env/dynamic/private';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { cached, keys, tags } from '@minion-stack/cache';
import { scopeData } from './base';
import { isStopword, isWordlike, scoreToLabel } from '$lib/components/crm/crm-insights';
import { getOpenRouterModel } from '$server/llm';

const sentimentItemSchema = z.object({ i: z.number(), score: z.number() });

const insightsTags = (orgId: string) => tags.tenantDomain(orgId, 'crm');

/**
 * Most-used words in inbound client messages over a date range. Postgres-native
 * frequency via ts_stat over to_tsvector('spanish', content) — Spanish stemming
 * + stopword removal for free; an extra denylist trims chat noise. Cached 5m by
 * range (message ingest does not bust the CRM cache, and word freq is not
 * real-time critical). from/to are pre-validated ISO timestamps; limit is an int.
 */
export function wordFrequency(
  ctx: CoreCtx,
  opts: { fromIso: string; toIso: string; limit?: number },
): Promise<{ word: string; count: number }[]> {
  const limit = Math.min(200, Math.max(10, Math.floor(opts.limit ?? 80)));
  // Normalize the date bounds to canonical ISO before they're inlined into the
  // ts_stat() literal below — a parsed-and-reserialized timestamp cannot carry
  // SQL metacharacters, so this closes the injection surface even if a future
  // caller passes an untrusted string.
  const from = new Date(opts.fromIso);
  const to = new Date(opts.toIso);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new Error('wordFrequency: invalid date range');
  }
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  return cached(
    keys.hub('crm-wordfreq', {
      t: ctx.tenantId,
      d: scopeData({ from: fromIso, to: toIso, limit }),
    }),
    { ttl: '5m', swr: '1m', tags: [...insightsTags(ctx.tenantId)] },
    () =>
      withOrgCore(ctx, async (tx) => {
        // ts_stat's argument is a literal SQL string; the org is scoped by the GUC
        // inside the withOrgCore tx. fromIso/toIso are canonical ISO strings
        // (parsed+reserialized above) and limit is a clamped int — safe to inline.
        // 'simple' (not 'spanish') = lowercase + tokenize but NO stemming, so words
        // render in full ("relleno", not the stem "rellen"). Stopwords are stripped
        // app-side via isStopword (simple keeps them). See crm-insights.ts.
        const inner = `select to_tsvector('simple', coalesce(content,'')) from messages
          where org_id = current_setting('app.current_org_id', true)
            and direction = 'inbound' and is_bot is not true
            and coalesce(occurred_at, created_at) >= '${fromIso}'::timestamptz
            and coalesce(occurred_at, created_at) <= '${toIso}'::timestamptz`;
        const rows = (await tx.execute(sql`
          select word, nentry::int as count
          from ts_stat(${inner})
          where char_length(word) >= 3
          order by nentry desc
          limit ${sql.raw(String(limit * 2))}
        `)) as unknown as Array<{ word: string; count: number }>;
        return rows
          .map((r) => ({ word: String(r.word), count: Number(r.count) }))
          .filter((r) => isWordlike(r.word) && !isStopword(r.word))
          .slice(0, limit);
      }),
  );
}

// Cheap model on purpose: chat-day scoring is high-volume, low-difficulty.
const SENTIMENT_MODEL = env.CRM_SENTIMENT_MODEL || 'google/gemini-2.5-flash-lite';

/**
 * Score sentiment for inbound messages that don't yet have a sentiment row.
 * Scoring unit is the CHAT-DAY: all of one chat's unscored inbound messages on
 * one calendar day are scored together (one score per group, written to every
 * message in it) — a day's conversation is the meaningful sentiment unit, and
 * it cuts model tokens vs per-message scoring. Failures are swallowed
 * (messages stay unscored, retried next run) so the page never breaks.
 * Returns how many message rows were written and the exact affected UTC days.
 */
export interface SentimentBatchResult {
  scored: number;
  affectedDays: string[];
}

const emptySentimentBatch = (): SentimentBatchResult => ({
  scored: 0,
  affectedDays: [],
});

/** Sentiment scoring looks back 90 days (owner decision 2026-12-04), from the
 *  start of today so chat-days stay whole; older messages are never scored.
 *  Matches the weekly 90-day full rollup refresh. */
const SENTIMENT_WINDOW_START = sql`date_trunc('day', now()) - interval '90 days'`;

export async function scoreSentimentBatch(
  ctx: CoreCtx,
  opts?: { cap?: number },
): Promise<SentimentBatchResult> {
  // cap = chat-day groups per call (each group covers many messages).
  const cap = Math.min(100, Math.max(1, Math.floor(opts?.cap ?? 50)));
  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey) return emptySentimentBatch();

  const pending = await withOrgCore(ctx, async (tx) => {
    return (await tx.execute(sql`
      with pending_days as (
        select m.chat_id, date_trunc('day', coalesce(m.occurred_at, m.created_at)) as day
        from messages m
        where m.org_id = current_setting('app.current_org_id', true)
          and m.direction = 'inbound' and m.is_bot is not true
          and m.content is not null and length(trim(m.content)) > 0
          and coalesce(m.occurred_at, m.created_at) >= ${SENTIMENT_WINDOW_START}
          and not exists (
            select 1 from crm_message_sentiment s
            where s.org_id = m.org_id and s.message_id = m.id
          )
        group by 1, 2
        order by 2 desc
        limit ${sql.raw(String(cap))}
      )
      select m.id::text as id, m.chat_id, to_char(p.day, 'YYYY-MM-DD') as day, m.content
      from pending_days p
      join messages m on m.org_id = current_setting('app.current_org_id', true)
        and m.chat_id = p.chat_id
        -- Redundant with the day match (every p.day is inside the window), but it
        -- lets the planner range-scan instead of reading every eligible message.
        and coalesce(m.occurred_at, m.created_at) >= ${SENTIMENT_WINDOW_START}
        and date_trunc('day', coalesce(m.occurred_at, m.created_at)) = p.day
        and m.direction = 'inbound' and m.is_bot is not true
        and m.content is not null and length(trim(m.content)) > 0
      order by p.day desc, m.chat_id, coalesce(m.occurred_at, m.created_at)
    `)) as unknown as Array<{ id: string; chat_id: string; day: string; content: string }>;
  });
  if (pending.length === 0) return emptySentimentBatch();

  // Group into chat-days, preserving message order within each group.
  const groups: { ids: string[]; texts: string[]; day: string }[] = [];
  const byKey = new Map<string, number>();
  for (const m of pending) {
    const key = `${m.chat_id}\u0000${m.day}`;
    let idx = byKey.get(key);
    if (idx === undefined) {
      idx = groups.length;
      byKey.set(key, idx);
      groups.push({ ids: [], texts: [], day: m.day });
    }
    groups[idx].ids.push(m.id);
    groups[idx].texts.push(m.content.slice(0, 300).replace(/\n/g, ' '));
  }

  const transcript = groups
    .map((g, i) => `${i + 1}. ${g.texts.join(' | ').slice(0, 900)}`)
    .join('\n');
  const prompt = `You score the SENTIMENT of customer conversations with a Peruvian aesthetics clinic (mostly Spanish). Each numbered item is ONE customer's messages from ONE day, in order, separated by " | ". Return a single overall score in [-1, 1] per item: -1 very negative/upset, 0 neutral/informational, 1 very positive/enthusiastic.

Return ONLY a JSON array of objects in the same order: [{"i":1,"score":0.0}, ...]. No prose.

Conversations:
${transcript}`;

  let scores: Array<{ i: number; score: number }> = [];
  try {
    const { object } = await generateObject({
      model: getOpenRouterModel(SENTIMENT_MODEL),
      output: 'array',
      schema: sentimentItemSchema,
      prompt,
      temperature: 0,
    });
    scores = object
      .filter((p) => typeof p.i === 'number' && typeof p.score === 'number')
      .map((p) => ({ i: p.i, score: Math.max(-1, Math.min(1, p.score)) }));
  } catch {
    return emptySentimentBatch(); // leave unscored; retried next run
  }
  if (scores.length === 0) return emptySentimentBatch();

  // Fan the group score out to every message in the chat-day.
  const rows = scores
    .filter((s) => s.i >= 1 && s.i <= groups.length)
    .flatMap((s) =>
      groups[s.i - 1].ids.map((id) => ({
        id,
        day: groups[s.i - 1].day,
        score: s.score,
        label: scoreToLabel(s.score),
      })),
    );
  if (rows.length === 0) return emptySentimentBatch();

  await withOrgCore(ctx, async (tx) => {
    const values = sql.join(
      rows.map(
        (r) =>
          sql`(current_setting('app.current_org_id', true), ${r.id}::uuid, ${r.score}, ${r.label}, ${SENTIMENT_MODEL})`,
      ),
      sql`, `,
    );
    await tx.execute(sql`
      insert into crm_message_sentiment (org_id, message_id, score, label, model)
      values ${values}
      on conflict (org_id, message_id) do nothing
    `);
  });
  const affectedDays = [...new Set(rows.map((row) => row.day))].sort();
  return {
    scored: rows.length,
    affectedDays,
  };
}

export type SentimentGranularity = 'day' | 'week' | 'month';
const GRANULARITIES: readonly SentimentGranularity[] = ['day', 'week', 'month'];
export function toSentimentGranularity(v: string | null): SentimentGranularity {
  return (GRANULARITIES as readonly string[]).includes(v ?? '')
    ? (v as SentimentGranularity)
    : 'day';
}

/**
 * Average sentiment trend over message history, bucketed by day/week/month.
 * Anchored to the message's own timestamp (occurred_at), NOT analyzed_at — so
 * the trend reflects when customers actually wrote, even though scoring
 * happens in later batches. Aggregation is chat-day first (one value per chat
 * per day — dedupes the fan-out rows chat-day scoring writes, and stops one
 * chatty customer from dominating a bucket), then averaged into the bucket.
 * `n` stays the scored-message count (what the UI reports). Full history.
 */
export function sentimentByDay(
  ctx: CoreCtx,
  opts?: { granularity?: SentimentGranularity },
): Promise<{ day: string; avg: number; n: number }[]> {
  const gran = toSentimentGranularity(opts?.granularity ?? 'day'); // whitelisted → safe to inline
  return withOrgCore(ctx, async (tx) => {
    const rows = (await tx.execute(sql`
      with chat_day as (
        select m.chat_id,
               date_trunc('day', coalesce(m.occurred_at, m.created_at)) as d,
               avg(s.score)::float8 as score, count(*)::int as n
        from crm_message_sentiment s
        join messages m on m.id = s.message_id and m.org_id = s.org_id
        where s.org_id = current_setting('app.current_org_id', true)
        group by 1, 2
      )
      select to_char(date_trunc('${sql.raw(gran)}', d), 'YYYY-MM-DD') as day,
             avg(score)::float8 as avg, sum(n)::int as n
      from chat_day
      group by 1 order by 1
    `)) as unknown as Array<{ day: string; avg: number; n: number }>;
    return rows.map((r) => ({ day: String(r.day), avg: Number(r.avg), n: Number(r.n) }));
  });
}

/** Trailing-30d average sentiment, or null when nothing scored. */
export function currentSentiment(
  ctx: CoreCtx,
  excludeInstagram = false,
): Promise<{ avg: number; n: number } | null> {
  return withOrgCore(ctx, async (tx) => {
    const [r] = (await tx.execute(sql`
      select avg(s.score)::float8 as avg, count(*)::int as n
      from crm_message_sentiment s
      ${excludeInstagram ? sql`join messages m on m.id = s.message_id and m.org_id = s.org_id` : sql.empty()}
      where s.org_id = current_setting('app.current_org_id', true)
        and s.analyzed_at >= now() - interval '30 days'
        ${excludeInstagram ? sql`and lower(m.channel) <> 'instagram'` : sql.empty()}
    `)) as unknown as Array<{ avg: number | null; n: number }>;
    if (!r || Number(r.n) === 0) return null;
    return { avg: Number(r.avg ?? 0), n: Number(r.n) };
  });
}
