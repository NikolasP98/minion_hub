import { cached, keys, tags } from '@minion-stack/cache';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { scopeData } from './base';
import { currentSentiment, type SentimentGranularity } from './crm-insights.service';
import { wordFrequencyRollup } from './crm-word-frequency-rollup.service';
import { sentimentByDayRollup } from './crm-sentiment-rollup.service';
import { getWinAnalysis, winIndexStatus } from './crm-similarity.service';
import { conversationThemes, pendingAnalysisCount } from './crm-conversation-analysis.service';
import type { readInstagramProjection } from './meta/instagram-request';

export type CrmInsightsRange = '30d' | '90d' | '365d' | 'all';

export interface CrmInsightsDashboardOptions {
  range: CrmInsightsRange;
  sentimentGranularity: SentimentGranularity;
  fromIso: string;
  toIso: string;
  /** Record-level (if-owner) scope — see the gating note below. */
  ownerId?: string;
  ownerContactIds?: string[];
  instagram?: Awaited<ReturnType<typeof readInstagramProjection>>;
}

export async function crmInsightsOwnerContacts(
  tx: CoreTx,
  ctx: CoreCtx,
  ownerId: string,
  lock = false,
) {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from crm_contacts
    where org_id = ${ctx.tenantId} and owner_id = ${ownerId}::uuid and deleted_at is null
    order by id
    ${lock ? sql`for share` : sql.empty()}
  `);
  return rows.map(({ id }) => id);
}

/** Capture the owner-contact set before preparing an authorized CRM dataset response. */
export function readCrmInsightsOwnerContacts(ctx: CoreCtx, ownerId: string) {
  return withOrgCore(ctx, (tx) => crmInsightsOwnerContacts(tx, ctx, ownerId));
}

/**
 * One stable, stale-while-revalidate snapshot for the whole Insights page.
 * The old page keyed its expensive word-frequency cache with Date.now-derived
 * ISO bounds, so every navigation generated a unique key and re-ran the 6–11s
 * ts_stat scan. Range + granularity are the user-visible semantics and remain
 * stable for the TTL; the first caller's exact rolling bounds become the
 * snapshot boundary until the background refresh replaces it.
 *
 * `ownerId` scopes `themes`/`pendingAnalysis` for real (both join through
 * `crm_conversation_analysis`/`crm_conversation_index`'s own `contact_id`).
 * `words`/`sentiment`/`current`/`winIndex`/`winAnalysis` are precomputed
 * ORG-WIDE rollups (`crm_word_frequency_daily`, `crm_sentiment_chat_daily`,
 * `crm_win_embeddings`, and the single-row win-analysis settings blob) with no
 * owner dimension baked into the rollup itself — scoping them needs a rollup
 * redesign (an owner_id column threaded through each refresh pipeline), out
 * of this slice. An owner-scoped caller gets each field's own no-data/disabled
 * shape instead, computed (and cached, under the ownerId-keyed cache entry
 * below) BEFORE the org-wide query ever runs — never org-wide data trimmed
 * after the fact.
 * TODO(handoff): scope word-frequency/sentiment/win-index rollups by owner
 * (needs an owner_id dimension on crm_word_frequency_daily,
 * crm_sentiment_chat_daily, crm_win_embeddings + a per-owner win analysis).
 * Spec 202 projects source rows for words, sentiment, themes and pending
 * analysis. Historical win summaries and vectors lack source lineage.
 * TODO(handoff): Qualify CRM win-index and win-analysis lineage in the item 143 handoff.
 */
export function crmInsightsDashboard(ctx: CoreCtx, opts: CrmInsightsDashboardOptions) {
  const { ownerId, ownerContactIds, instagram } = opts;
  const ownership =
    ownerContactIds && createHash('sha256').update(ownerContactIds.join(',')).digest('hex');
  const excludeInstagram = instagram?.includeInstagram === false;
  const withholdWin = ownerId || excludeInstagram;
  return cached(
    keys.hub('crm-insights-dashboard', {
      t: ctx.tenantId,
      d: scopeData({
        range: opts.range,
        sentimentGranularity: opts.sentimentGranularity,
        ownerId,
        ownership,
        viewer: instagram ? ctx.profileId : undefined,
        instagram:
          instagram && `${instagram.includeInstagram ? 'on' : 'off'}:${instagram.revision}`,
      }),
    }),
    {
      ttl: '5m',
      swr: '30m',
      tags: [...tags.tenantDomain(ctx.tenantId, 'crm')],
    },
    async () => {
      const [words, sentiment, current, winIndex, winAnalysis, themes, pendingAnalysis] =
        await Promise.all([
          ownerId
            ? Promise.resolve([])
            : wordFrequencyRollup(ctx, {
                fromIso: opts.fromIso,
                toIso: opts.toIso,
                limit: 60,
                excludeInstagram,
              }),
          ownerId
            ? Promise.resolve([])
            : sentimentByDayRollup(ctx, {
                granularity: opts.sentimentGranularity,
                excludeInstagram,
              }),
          ownerId ? Promise.resolve(null) : currentSentiment(ctx, excludeInstagram),
          withholdWin
            ? Promise.resolve({ count: 0, builtAt: null, thin: false })
            : winIndexStatus(ctx),
          withholdWin ? Promise.resolve(null) : getWinAnalysis(ctx),
          conversationThemes(ctx, {
            since: opts.range === 'all' ? undefined : opts.fromIso,
            ownerId,
            ownerContactIds,
            excludeInstagram,
          }),
          ownerContactIds
            ? pendingAnalysisCount(ctx, ownerId, excludeInstagram, ownerContactIds)
            : excludeInstagram
              ? pendingAnalysisCount(ctx, ownerId, true)
              : pendingAnalysisCount(ctx, ownerId),
        ]);
      return { words, sentiment, current, winIndex, winAnalysis, themes, pendingAnalysis };
    },
  );
}
