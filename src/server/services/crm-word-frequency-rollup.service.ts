import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getCoreDb } from '$server/db/pg-client';
import { withOrgCore } from '$server/db/with-org-core';
import { isStopword, isWordlike } from '$lib/components/crm/crm-insights';

function canonicalRange(fromIso: string, toIso: string): { fromIso: string; toIso: string } {
  const from = new Date(fromIso);
  const to = new Date(toIso);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
    throw new Error('wordFrequencyRollup: invalid date range');
  }
  return { fromIso: from.toISOString(), toIso: to.toISOString() };
}

/** Complete UTC-day document frequency. The shared daily rollup has no
 * channel dimension, so a scoped read tokenizes only permitted messages. */
export function wordFrequencyRollup(
  ctx: CoreCtx,
  opts: { fromIso: string; toIso: string; limit?: number; excludeInstagram?: boolean },
): Promise<{ word: string; count: number }[]> {
  const { fromIso, toIso } = canonicalRange(opts.fromIso, opts.toIso);
  const limit = Math.min(200, Math.max(10, Math.floor(opts.limit ?? 80)));
  const fromDay = sql`(${fromIso}::timestamptz at time zone 'UTC')::date`;
  const toDay = sql`(${toIso}::timestamptz at time zone 'UTC')::date`;
  const documents = opts.excludeInstagram
    ? sql`
        select lexeme.word, 1 as document_count
        from messages m
        cross join lateral unnest(
          tsvector_to_array(to_tsvector('simple', coalesce(m.content, '')))
        ) as lexeme(word)
        where m.org_id = current_setting('app.current_org_id', true)
          and lower(m.channel) <> 'instagram'
          and m.direction = 'inbound' and m.is_bot is not true
          and coalesce(m.occurred_at, m.created_at) >= (${fromDay}::timestamp at time zone 'UTC')
          and coalesce(m.occurred_at, m.created_at) < ((${toDay} + 1)::timestamp at time zone 'UTC')
      `
    : sql`
        select word, document_count
        from crm_word_frequency_daily
        where org_id = current_setting('app.current_org_id', true)
          and day between ${fromDay} and ${toDay}
      `;
  return withOrgCore(ctx, async (tx) => {
    const rows = (await tx.execute(sql`
      select word, sum(document_count)::int as count
      from (${documents}) documents
      where char_length(word) >= 3
      group by word
      order by sum(document_count) desc
      limit ${sql.raw(String(limit * 2))}
    `)) as unknown as Array<{ word: string; count: number }>;
    return rows
      .map((row) => ({ word: String(row.word), count: Number(row.count) }))
      .filter((row) => isWordlike(row.word) && !isStopword(row.word))
      .slice(0, limit);
  });
}

export async function refreshWordFrequencyRollup(days: number): Promise<number> {
  const boundedDays = Math.min(4_000, Math.max(1, Math.floor(days)));
  const rows = (await getCoreDb().execute(sql`
    select public.crm_refresh_word_frequency_daily(
      (current_date - (${boundedDays}::int - 1))::date,
      current_date
    )::bigint as refreshed
  `)) as unknown as Array<{ refreshed: number | string }>;
  return Number(rows[0]?.refreshed ?? 0);
}
