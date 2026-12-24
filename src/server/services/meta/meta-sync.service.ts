/**
 * Meta sync dispatcher (spec §6, 2026-07-04-meta-business-integration, WP5).
 * `runJob` claims one job and advances it by one bounded slice: posts/ig-media
 * insights, ad-account daily insights, or page conversations → the shared
 * `messages` ledger. Each slice is capped by an ITEM count (not a time budget
 * — spec §6 calls out "~40 posts / 90 ad-days per claim"), which keeps a
 * single serverless invocation short without needing wall-clock bookkeeping.
 * Resume state across slices is a small JSON blob in `meta_sync_jobs
 * .page_cursor`: `{ i, next? }` — `i` indexes into a deterministic
 * (sorted-by-external-id) target list, `next` is Graph's own pagination
 * cursor for whichever target was mid-page when the slice ended. Secrets are
 * removed before persistence and restored from the encrypted connection token
 * only when the next slice issues the request.
 *
 * Connections/assets are read via meta-connections.service.ts (WP4) — this
 * file only WRITES meta_post_insights / meta_ad_insights / messages and the
 * job row itself, and reuses WP2's graph-read.ts client as-is.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, gte, isNull, lt, ne, sql } from 'drizzle-orm';
import { env } from '$env/dynamic/private';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { getCoreDb } from '$server/db/pg-client';
import type { CoreCtx } from '$server/auth/core-ctx';
import { decrypt, encrypt } from '$server/auth/crypto';
import { isStorageConfigured } from '$server/storage/blob';
import {
  metaConnections,
  metaPostInsights,
  metaAdInsights,
  metaPostMedia,
  metaSyncJobs,
  metaSyncTargetProgress,
  type MetaConnection,
  type MetaAsset,
  type MetaSyncJob,
} from '$server/db/pg-meta-schema';
import { listConnections, listAssets } from './meta-connections.service';
import {
  listPagePosts,
  postInsights,
  listIgMedia,
  igMediaInsights,
  adInsights,
  listAdsWithStoryIds,
  listConversations,
  listIgLoginConversations,
  normalizeIgConvo,
  getIgLoginUser,
  fetchNextPage,
  refreshIgToken,
  pickPreviewUrl,
  type PagePost,
  type IgMedia,
  type MetricInsight,
  type AdInsightRow,
  type AdStoryLink,
  type Conversation,
} from './graph-read';
import {
  bustMessageCaches,
  completeOwnedMessageInsert,
  insertMessagesInOwnedTransaction,
  type IngestRow,
} from '../messages.service';
import {
  claimJob,
  claimMetaJobInTransaction,
  enqueueJob,
  leaseFor,
  settleJob,
  settleMetaJobInTransaction,
} from './meta-sync-jobs.service';
import {
  isMetaOwnershipLost,
  liveMetaJob,
  startMetaJobExecution,
  type MetaJobExecution,
} from './meta-sync-execution';
import {
  parseResume,
  serializeResume,
  cursorAfterPage,
  hasAdsCursorProgress,
} from './meta-sync-cursor';
export { sanitizeGraphPagingUrl } from './meta-sync-cursor';
import {
  recordPostMediaInTransaction,
  claimPendingMedia,
  sanitizeError,
} from './meta-post-media.service';
import { upsertAdPostsInTransaction, type AdPostInsertRow } from './meta-ad-posts.service';
import { mirrorMediaCandidate, reconcileMediaCleanup } from './meta-media-mirror.service';
import { bustSocialsCache } from './meta-insights.service';
import {
  readInstagramPolicy,
  withLockedInstagramPolicy,
  type InstagramPolicy,
  type InstagramRuntime,
} from './instagram-policy.service';
import { loopbackMetaFetch } from './instagram-request';
import { InstagramLanePaused, instagramSyncLane } from './instagram-sync-lane';
import { InstagramRefreshDeferred, refreshSelectedInstagram } from './instagram-selected-refresh';
import {
  META_MANUAL_TARGET_RUN,
  pendingMetaTargets,
  readMetaSyncTargets,
  readMetaSyncTargetsInTransaction,
  readScopedMetaJob,
  targetDue,
  type MetaSyncTarget,
} from './meta-sync-targets';

type InstagramJobScope = {
  policy: InstagramPolicy;
  runtime: InstagramRuntime | null;
  connections?: ReadonlyMap<string, MetaConnection>;
};
const legacyScope: InstagramJobScope = { policy: { mode: 'legacy' }, runtime: null };

/**
 * Shared Graph opts carrying the App Secret so every authenticated read sends
 * `appsecret_proof` (the app enforces "Require app secret proof for server API
 * calls" — without it Graph rejects with code 100 and no data is returned).
 * fetchNextPage() also gets it: SOME `paging.next` links echo the original
 * appsecret_proof, but /insights links do not (live-verified code-100 on page 2
 * of a chunked ad-insights pull) — fetchNextPage re-derives it when needed.
 */
const graphAuthOpts = (signal?: AbortSignal) => ({ appSecret: env.META_APP_SECRET, signal });

// Each post now costs ~0 extra Graph calls beyond pagination (see the
// insights-denial memoization in syncPosts), so a slice can carry far more
// than the old per-post-insight-call budget of 40.
const MAX_POSTS_PER_SLICE = 150;
const MAX_AD_ROWS_PER_SLICE = 90;
const MAX_CONVERSATIONS_PER_SLICE = 100;
const BACKFILL_DAYS = 90;

/** Spec §6/§11: inline-capped, no new job kind — a handful of thumbnails per
 *  slice, decoupled from the posts/metrics budget above. */
const MEDIA_MIRROR_CAP = 10;

export function defaultSinceDate(days = BACKFILL_DAYS, now: Date = new Date()): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

export function computeAdsUntil(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Full-history "Sync now" windows (POST /api/meta/sync/run?full=1)
// ---------------------------------------------------------------------------

export type SyncKind = 'posts' | 'ads' | 'messages' | 'messages_tail';

/** Facebook's founding year — Graph accepts an arbitrarily old `since`, so this is effectively "everything". */
export const FULL_HISTORY_SINCE = '2004-01-01';

/** Meta's ad-insights lookback cap is documented as ~37 months; clamp to 36 to stay safely inside it. */
const AD_INSIGHTS_LOOKBACK_MONTHS = 36;

export function fullAdsHistorySince(now: Date = new Date()): string {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - AD_INSIGHTS_LOOKBACK_MONTHS);
  return d.toISOString().slice(0, 10);
}

/** Since-window for a "Sync now" enqueue. Non-full: unchanged 90-day default for every kind. */
export function resolveSyncSince(kind: SyncKind, full: boolean, now: Date = new Date()): string {
  if (!full) return defaultSinceDate(undefined, now);
  return kind === 'ads' ? fullAdsHistorySince(now) : FULL_HISTORY_SINCE;
}

/**
 * Ads restatement window (spec §6): re-pull the last 2 days for attribution
 * settling, but never go further back than the 90-day backfill floor.
 * Pure — unit-tested directly.
 */
export function computeAdsSince(lastSyncedDate: string | null, now: Date = new Date()): string {
  const floor = now.getTime() - BACKFILL_DAYS * 86_400_000;
  if (!lastSyncedDate) return new Date(floor).toISOString().slice(0, 10);
  const restated = Date.parse(`${lastSyncedDate}T00:00:00Z`) - 2 * 86_400_000;
  return new Date(Math.max(restated, floor)).toISOString().slice(0, 10);
}

/** Total tries per ads time-window before it's skipped (transient Graph
 *  failures — rate limits, 5xx — park the job and retry on a later tick). */
const MAX_WINDOW_ATTEMPTS = 3;

/**
 * Split [since, until] into consecutive ≤chunkDays windows (inclusive dates).
 * Meta rejects daily×ad-level insights over long ranges with "Please reduce
 * the amount of data you're asking for" (code 1) — pull quarter-sized windows.
 */
export function adTimeWindows(
  since: string,
  until: string,
  chunkDays = 90,
): Array<{ since: string; until: string }> {
  const DAY = 86_400_000;
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  const end = Date.parse(`${until}T00:00:00Z`);
  let s = Date.parse(`${since}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(end) || s > end) return [{ since, until }];
  const out: Array<{ since: string; until: string }> = [];
  while (s <= end) {
    const e = Math.min(s + (chunkDays - 1) * DAY, end);
    out.push({ since: iso(s), until: iso(e) });
    s = e + DAY;
  }
  return out;
}

function decryptOrNull(
  ciphertext: string | null | undefined,
  iv: string | null | undefined,
): string | null {
  if (!ciphertext || !iv) return null;
  try {
    return decrypt(ciphertext, iv);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pure mapping: Graph conversation message → messages-ledger IngestRow
// ---------------------------------------------------------------------------

function extractId(v: unknown): string | null {
  if (v && typeof v === 'object' && 'id' in v) {
    const id = (v as { id?: unknown }).id;
    return typeof id === 'string' ? id : null;
  }
  return null;
}

function extractName(v: unknown): string | null {
  if (v && typeof v === 'object' && 'name' in v) {
    const name = (v as { name?: unknown }).name;
    return typeof name === 'string' ? name : null;
  }
  return null;
}

function extractParticipantIds(participants: unknown): string[] {
  const data = (participants as { data?: unknown[] } | undefined)?.data;
  if (!Array.isArray(data)) return [];
  return data.map(extractId).filter((id): id is string => id != null);
}

/** id → name for every participant, so an inbound message's customer id can
 *  resolve to a display name (Graph's per-message `from` also carries a name,
 *  used as a fallback when a participant is missing from the list). */
function extractParticipantNames(participants: unknown): Map<string, string> {
  const data = (participants as { data?: unknown[] } | undefined)?.data;
  const map = new Map<string, string>();
  if (!Array.isArray(data)) return map;
  for (const p of data) {
    const id = extractId(p);
    const name = extractName(p);
    if (id && name) map.set(id, name);
  }
  return map;
}

type ConvoMessage = NonNullable<Conversation['messages']>['data'] extends Array<infer M> | undefined
  ? M
  : never;

/**
 * `chatId` is always the customer's participant id (both directions — matches
 * crm-send.service.ts's `buildOutboundRow` and the harvest anti-join in
 * crm-contacts.service.ts, which key `crm_contact_identities.external_id` off
 * inbound `sender_id` and expect `chat_id` to agree). `senderId` is whoever
 * authored THIS message (customer for inbound, the page for outbound).
 * `accountId` is the page — the business side of the channel.
 */
export function toMetaIngestRow(args: {
  message: ConvoMessage;
  participants: unknown;
  pageExternalId: string;
  channel: 'messenger' | 'instagram';
  /** Page's display name (from meta_assets.name) — the sender_name for
   *  outbound (page-authored) messages. */
  pageName?: string | null;
}): IngestRow | null {
  const fromId = extractId(args.message.from);
  if (!fromId) return null;
  const direction: 'inbound' | 'outbound' = fromId === args.pageExternalId ? 'outbound' : 'inbound';
  const participantIds = extractParticipantIds(args.participants);
  const customerId =
    participantIds.find((id) => id !== args.pageExternalId) ??
    (direction === 'inbound' ? fromId : null);
  if (!customerId) return null; // can't resolve the non-page side (e.g. malformed participants) — skip
  const occurredAt = args.message.created_time ? Date.parse(args.message.created_time) : NaN;
  // Outbound = the page authored it → its catalog name. Inbound = the
  // customer → their participant name, falling back to the per-message
  // `from` name (Graph sometimes omits a participant from the top-level list).
  const senderName =
    direction === 'outbound'
      ? (args.pageName ?? null)
      : (extractParticipantNames(args.participants).get(fromId) ?? extractName(args.message.from));
  return {
    clientId: `meta:${args.channel}:${args.message.id}`,
    direction,
    channel: args.channel,
    accountId: args.pageExternalId,
    chatId: customerId,
    isGroup: false,
    senderId: fromId,
    senderName,
    senderHandle: null,
    isBot: false,
    content: args.message.message ?? null,
    messageId: args.message.id,
    agentId: null,
    sessionKey: null,
    success: true,
    error: null,
    occurredAt: Number.isFinite(occurredAt) ? occurredAt : null,
    metadata: {},
  };
}

// ---------------------------------------------------------------------------
// Pure mapping: Graph post/media insight metrics → meta_post_insights rows
// ---------------------------------------------------------------------------

type PostInsightRow = typeof metaPostInsights.$inferInsert;

/**
 * One row per metric that resolved to a finite number. Non-numeric metrics
 * (e.g. `post_reactions_by_type_total`'s breakdown object) degrade — counted,
 * not stored — rather than failing the post. `metrics` is only ever non-empty
 * here (graph-read's per-metric fallback already collapses "everything
 * failed" to `ok:false`, handled by the caller before this runs).
 */
export function metricInsightsToRows(
  metrics: MetricInsight[],
  meta: {
    orgId: string;
    assetId: string;
    platform: 'fb' | 'ig';
    postId: string;
    permalink: string | null;
    caption: string | null;
    mediaType: string | null;
    postedAt: Date | null;
    isPromoted: boolean;
  },
): { rows: PostInsightRow[]; nonNumeric: number } {
  const rows: PostInsightRow[] = [];
  let nonNumeric = 0;
  for (const m of metrics) {
    const period = m.period ?? 'lifetime';
    const last = m.values && m.values.length > 0 ? m.values[m.values.length - 1] : undefined;
    const num = last ? Number(last.value) : NaN;
    if (!Number.isFinite(num)) {
      nonNumeric++;
      continue;
    }
    rows.push({
      orgId: meta.orgId,
      assetId: meta.assetId,
      platform: meta.platform,
      postId: meta.postId,
      permalink: meta.permalink,
      caption: meta.caption,
      mediaType: meta.mediaType,
      postedAt: meta.postedAt,
      isPromoted: meta.isPromoted,
      metric: m.name,
      value: String(num),
      period,
    });
  }
  return { rows, nonNumeric };
}

/**
 * Engagement-count fallback (spec §10 gap: `read_insights` is unobtainable for
 * this app, so `postInsights`/`igMediaInsights` are permanently denied). These
 * three counts come straight off the post/media object via fields that only
 * need `pages_read_engagement` + a page token, so they land even when
 * `/insights` is 100% denied. Always emitted — including as `0` — so a synced
 * post always has *something* in `meta_post_insights` (that's the fix: an
 * empty Posts tab was the `metricsDenied` → zero-rows chain, not a UI bug).
 */
export function fallbackEngagementRows(
  post: { id: string } & Partial<PagePost> & Partial<IgMedia>,
  meta: {
    orgId: string;
    assetId: string;
    platform: 'fb' | 'ig';
    permalink: string | null;
    caption: string | null;
    mediaType: string | null;
    postedAt: Date | null;
    isPromoted: boolean;
  },
): PostInsightRow[] {
  // FB: only `shares` is fetchable (reactions/comments summaries need the
  // unobtainable `pages_read_user_content` — see PAGE_POST_FIELDS). Emit it
  // even when absent (Graph omits `shares` on never-shared posts) so every
  // post has an anchor row and renders; the summary metrics only appear if
  // the scope is ever granted — never fabricated as 0.
  const counts: Record<string, number | undefined> =
    meta.platform === 'fb'
      ? {
          shares_total: post.shares?.count ?? 0,
          ...(post.reactions?.summary?.total_count !== undefined && {
            reactions_total: post.reactions.summary.total_count,
          }),
          ...(post.comments?.summary?.total_count !== undefined && {
            comments_total: post.comments.summary.total_count,
          }),
        }
      : {
          reactions_total: post.like_count,
          comments_total: post.comments_count,
        };
  return Object.entries(counts).map(([metric, value]) => ({
    orgId: meta.orgId,
    assetId: meta.assetId,
    platform: meta.platform,
    postId: post.id,
    permalink: meta.permalink,
    caption: meta.caption,
    mediaType: meta.mediaType,
    postedAt: meta.postedAt,
    isPromoted: meta.isPromoted,
    metric,
    value: String(value ?? 0),
    period: 'lifetime',
  }));
}

function parseGraphDate(v: string | undefined): Date | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t) : null;
}

// ---------------------------------------------------------------------------
// Pure mapping: Graph ad insight row → meta_ad_insights insert row
// ---------------------------------------------------------------------------

type AdInsightInsertRow = typeof metaAdInsights.$inferInsert;

export function adInsightRowToInsert(
  row: AdInsightRow,
  ctx: { orgId: string; adAccountId: string; currency: string | null },
): AdInsightInsertRow | null {
  if (!row.ad_id || !row.date_start) return null; // can't upsert without the unique-index columns
  return {
    orgId: ctx.orgId,
    adAccountId: ctx.adAccountId,
    campaignId: row.campaign_id ?? null,
    campaignName: row.campaign_name ?? null,
    adsetId: row.adset_id ?? null,
    adsetName: row.adset_name ?? null,
    adId: row.ad_id,
    adName: row.ad_name ?? null,
    date: row.date_start,
    spend: row.spend ?? null,
    impressions: row.impressions != null ? Number(row.impressions) : null,
    reach: row.reach != null ? Number(row.reach) : null,
    clicks: row.clicks != null ? Number(row.clicks) : null,
    ctr: row.ctr ?? null,
    cpc: row.cpc ?? null,
    actions: row.actions ?? [],
    currency: ctx.currency,
  };
}

// ---------------------------------------------------------------------------
// Batch upserts
// ---------------------------------------------------------------------------

async function upsertPostInsightsInTransaction(tx: CoreTx, rows: PostInsightRow[]): Promise<void> {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    await tx
      .insert(metaPostInsights)
      .values(chunk)
      .onConflictDoUpdate({
        target: [
          metaPostInsights.orgId,
          metaPostInsights.postId,
          metaPostInsights.metric,
          metaPostInsights.period,
        ],
        set: {
          value: sql`excluded.value`,
          permalink: sql`excluded.permalink`,
          caption: sql`excluded.caption`,
          mediaType: sql`excluded.media_type`,
          postedAt: sql`excluded.posted_at`,
          isPromoted: sql`excluded.is_promoted`,
          fetchedAt: sql`clock_timestamp()`,
        },
      });
  }
}

async function upsertPostInsights(
  execution: MetaJobExecution,
  rows: PostInsightRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await execution.withOwnership((tx) => upsertPostInsightsInTransaction(tx, rows));
}

/**
 * Catch-up pass for rows synced before this feature existed (or a run where
 * the ad-account read was tolerated as a failure): flips `is_promoted` on any
 * already-stored row whose `post_id` is in the current story-id set. Never
 * flips it back off — a post that stops being an ad is still "was promoted"
 * for reporting purposes.
 */
async function markPromotedPosts(
  execution: MetaJobExecution,
  storyIds: Set<string>,
): Promise<void> {
  if (storyIds.size === 0) return;
  await execution.withOwnership((tx) =>
    tx.execute(
      // drizzle renders a JS array as a parenthesized value list — valid for
      // `in`, NOT for `any()` (which wants a real PG array).
      sql`update meta_post_insights set is_promoted = true where org_id = ${execution.lease.orgId} and post_id in ${[...storyIds]} and is_promoted = false`,
    ),
  );
}

/**
 * Capped mirror pass (spec §6, §11 — inline in the posts slice, no 4th job
 * kind): claims up to MEDIA_MIRROR_CAP `meta_post_media` rows still needing a
 * blob and mirrors each Meta CDN url into our own bucket via the existing
 * file service. Self-healing: a failed row's `source_url` gets refreshed by
 * the next posts sync (recordPostMedia), so a 403 on an expired url just
 * means the row retries next tick with a fresh one.
 *
 * Never throws — a media failure must not fail the posts job. Mutates
 * `counts` in place with mediaMirrored/mediaFailed/mediaSkipped, merged into
 * the posts job's counters same as everything else in this slice.
 */
async function mirrorPendingMedia(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  counts: Record<string, number>,
  includeInstagram = true,
): Promise<void> {
  if (!isStorageConfigured()) {
    // No blob storage configured (e.g. local dev without STORAGE_*/B2_* env) —
    // skip entirely, no network, no crash. Counted so it's visible in the job.
    counts.mediaSkipped = (counts.mediaSkipped ?? 0) + 1;
    return;
  }

  let pending: Awaited<ReturnType<typeof claimPendingMedia>>;
  try {
    pending = includeInstagram
      ? await claimPendingMedia(ctx, ctx.tenantId, MEDIA_MIRROR_CAP)
      : await claimPendingMedia(ctx, ctx.tenantId, MEDIA_MIRROR_CAP, false);
  } catch {
    return; // claim itself failed (DB hiccup) — never fail the posts job over this
  }

  let mirrored = 0;
  let failed = 0;
  for (const row of pending) {
    if (!row.sourceUrl) {
      // Shouldn't happen (claimed rows are pending/failed, both of which only
      // exist because a source_url was recorded) — tolerate defensively.
      await execution.withOwnership(async (tx) => {
        await tx
          .update(metaPostMedia)
          .set({
            status: 'failed',
            error: 'missing source_url',
            attempts: sql`${metaPostMedia.attempts} + 1`,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(metaPostMedia.orgId, row.orgId),
              eq(metaPostMedia.platform, row.platform),
              eq(metaPostMedia.postId, row.postId),
            ),
          );
      });
      failed++;
      continue;
    }
    try {
      const outcome = await mirrorMediaCandidate(ctx, execution, row);
      if (outcome === 'mirrored') mirrored++;
      else failed++;
    } catch (e) {
      if (isMetaOwnershipLost(e) || execution.signal.aborted) throw e;
      failed++;
    }
  }
  await reconcileMediaCleanup(execution);
  counts.mediaMirrored = (counts.mediaMirrored ?? 0) + mirrored;
  counts.mediaFailed = (counts.mediaFailed ?? 0) + failed;
}

async function upsertAdInsightsInTransaction(
  tx: CoreTx,
  rows: AdInsightInsertRow[],
): Promise<void> {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    await tx
      .insert(metaAdInsights)
      .values(chunk)
      .onConflictDoUpdate({
        target: [metaAdInsights.orgId, metaAdInsights.adId, metaAdInsights.date],
        set: {
          campaignId: sql`excluded.campaign_id`,
          campaignName: sql`excluded.campaign_name`,
          adsetId: sql`excluded.adset_id`,
          adsetName: sql`excluded.adset_name`,
          adName: sql`excluded.ad_name`,
          spend: sql`excluded.spend`,
          impressions: sql`excluded.impressions`,
          reach: sql`excluded.reach`,
          clicks: sql`excluded.clicks`,
          ctr: sql`excluded.ctr`,
          cpc: sql`excluded.cpc`,
          actions: sql`excluded.actions`,
          currency: sql`excluded.currency`,
          fetchedAt: sql`clock_timestamp()`,
        },
      });
  }
}

async function upsertAdInsights(
  execution: MetaJobExecution,
  rows: AdInsightInsertRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await execution.withOwnership((tx) => upsertAdInsightsInTransaction(tx, rows));
}

async function latestAdInsightDate(ctx: CoreCtx, adAccountId: string): Promise<string | null> {
  return withOrgCore(ctx, async (tx) => {
    const rows = (await tx.execute(
      sql`select max(date)::text as d from meta_ad_insights where org_id = ${ctx.tenantId} and ad_account_id = ${adAccountId}`,
    )) as unknown as Array<{ d: string | null }>;
    return rows[0]?.d ?? null;
  });
}

// ---------------------------------------------------------------------------
// Per-kind slice runners
// ---------------------------------------------------------------------------

type SliceResult = {
  cursor: string | null;
  counts: Record<string, number | string[]>;
  /** Scoped Instagram facts and target progress share the policy/lease commit. */
  writeFacts?: (tx: CoreTx) => Promise<void>;
  /** A provider error parked this window for retry, not forward progress. */
  retrying?: true;
  failed?: true;
  tokenExpired?: boolean;
  /** Which connection's token actually expired — only `syncPosts` can span more than one (see runJob). */
  expiredConnectionId?: string;
};

/**
 * Pure mapping: Graph ad→story links → meta_ad_posts insert rows. Drops ads
 * with no story id (dark post/deleted creative) — no row, same "no row =
 * unknown" convention as meta_post_media. Pure — unit-tested directly.
 */
export function adStoryLinksToRows(orgId: string, links: AdStoryLink[]): AdPostInsertRow[] {
  const rows: AdPostInsertRow[] = [];
  for (const link of links) {
    if (!link.storyId) continue;
    rows.push({ orgId, adId: link.adId, postId: link.storyId, platform: 'fb' });
  }
  return rows;
}

/**
 * Aggregates every enabled ad account's promoted-post story ids into one set,
 * AND persists the ad→post link (`meta_ad_posts`) for every ad that has one —
 * one Graph call (`listAdsWithStoryIds`) serves both (spec §3). Per-account
 * fetch failures are tolerated (counted, not fatal) — same posture as every
 * other per-target Graph call in this file; an ad with no story id (dark
 * post/deleted creative) contributes no row and no story id.
 *
 * Most ad creatives point at DARK posts — never published to the page feed,
 * so `syncPosts`'s own `recordPostMedia` call never sees them and
 * `meta_post_media` never gets a row for that post id. Feed the creative's
 * own `thumbnail_url` into the same mirror pipeline here instead: any link
 * carrying both a story id and a thumbnail url records a pending
 * `meta_post_media` row (platform 'fb' — story ids only come off FB ad
 * creatives). `recordPostMedia` already refreshes `source_url` on re-sync and
 * never downgrades an already-`mirrored` row, so this is safe to call every
 * sync pass. Deduped by post id first (a Map — last-write-wins on
 * thumbnailUrl) since multiple ads commonly share one story id; otherwise
 * the same post would be recorded once per ad instead of once per sync.
 */
async function collectPromotedStoryIds(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  userToken: string,
  adAccountAssets: MetaAsset[],
): Promise<{ storyIds: Set<string>; failed: number }> {
  const storyIds = new Set<string>();
  const darkPostThumbnails = new Map<string, string>(); // postId (storyId) -> creative thumbnail url
  let failed = 0;
  for (const asset of adAccountAssets) {
    const res = await listAdsWithStoryIds(
      asset.externalId,
      userToken,
      graphAuthOpts(execution.signal),
    );
    if (!res.ok) {
      failed++;
      continue;
    }
    const links = res.data ?? [];
    for (const link of links) {
      if (link.storyId) storyIds.add(link.storyId);
      // An ad's IG media id matches an organic IG post's id when the ad boosted
      // that post → flags it 'boosted' via the same is_promoted path as FB story
      // ids. Dark IG creatives (most ads) match no organic post — harmless no-op.
      if (link.igMediaId) storyIds.add(link.igMediaId);
      if (link.storyId && link.thumbnailUrl)
        darkPostThumbnails.set(link.storyId, link.thumbnailUrl);
    }
    const adPosts = adStoryLinksToRows(ctx.tenantId, links);
    if (adPosts.length > 0) {
      await execution.withOwnership((tx) => upsertAdPostsInTransaction(tx, adPosts));
    }
  }
  for (const [postId, thumbnailUrl] of darkPostThumbnails) {
    await execution.withOwnership((tx) =>
      recordPostMediaInTransaction(tx, {
        orgId: ctx.tenantId,
        platform: 'fb',
        postId,
        sourceUrl: thumbnailUrl,
        mediaType: null,
      }),
    );
  }
  return { storyIds, failed };
}

/**
 * `adStoryToken` is the FLB connection's user token (for ad-story linkage
 * only — IG-Login has no ad accounts). `tokensByConnection` resolves the
 * per-connection token for IG-Login-owned `ig` assets, whose token lives on
 * the connection itself, not on any parent page (spec
 * 2026-07-05-instagram-login-integration §7 — `parentPageId: null` is the
 * discriminator between an IG-Login asset and an FLB-discovered one).
 */
async function syncPosts(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  job: MetaSyncJob,
  assets: MetaAsset[],
  adStoryToken: string,
  tokensByConnection: Map<string, string | null>,
  scope = legacyScope,
): Promise<SliceResult> {
  const scoped = scope.policy.mode !== 'legacy';
  const fixtureFetch = scoped ? loopbackMetaFetch() : undefined;
  const pageAssets = assets.filter((a) => a.kind === 'page');
  const adAccountAssets = assets.filter((a) => a.kind === 'ad_account');
  const targets = assets
    .filter((a) => a.kind === 'page' || a.kind === 'ig')
    .sort((a, b) => a.externalId.localeCompare(b.externalId))
    .map((a) => ({ asset: a, platform: (a.kind === 'ig' ? 'ig' : 'fb') as 'fb' | 'ig' }));

  const since = job.since ?? defaultSinceDate();
  const resume = parseResume(job.pageCursor);
  const counts = {
    postsProcessed: 0,
    metricsDenied: 0,
    metricsSkipped: 0,
    igSkipped: 0,
    adStoryFetchFailed: 0,
  };
  const rowsToUpsert: PostInsightRow[] = [];

  // read_insights is permanently unobtainable for this app (spec §10) — the
  // first denial in this slice proves it for every remaining post, so stop
  // spending a Graph call per post on it. Engagement-count fallback still
  // lands for every post regardless.
  let insightsDenied = false;

  const { storyIds, failed: adStoryFetchFailed } =
    adStoryToken && !scoped
      ? await collectPromotedStoryIds(ctx, execution, adStoryToken, adAccountAssets)
      : { storyIds: new Set<string>(), failed: 0 };
  counts.adStoryFetchFailed = adStoryFetchFailed;

  for (let i = resume.i; i < targets.length; i++) {
    const { asset, platform } = targets[i];
    const lane =
      scoped && platform === 'ig'
        ? instagramSyncLane(ctx, execution, scope, asset, 'instagram_business_basic')
        : null;
    if (scoped && platform === 'ig' && !lane) continue;
    // IG-Login asset: no parent page at all — its token lives on the owning
    // connection. An FLB-discovered `ig` asset (via a Page's
    // instagram_business_account) always has parentPageId set.
    const isIgLogin = platform === 'ig' && !asset.parentPageId;
    const parentPage =
      platform === 'ig' && asset.parentPageId
        ? pageAssets.find((p) => p.externalId === asset.parentPageId)
        : undefined;
    const token =
      platform === 'fb'
        ? decryptOrNull(asset.pageTokenCiphertext, asset.pageTokenIv)
        : isIgLogin
          ? (tokensByConnection.get(asset.connectionId) ?? null)
          : decryptOrNull(parentPage?.pageTokenCiphertext, parentPage?.pageTokenIv);
    if (!token) {
      if (platform === 'ig') counts.igSkipped++;
      continue; // no usable token for this asset (permission/setup gap) — tolerate, next target
    }

    // IG-Login media reads hit graph.instagram.com directly (unversioned, no
    // Page/appsecret_proof in the loop) — see graph-read.ts's `versioned` opt
    // and the spec's §2.6 appsecret_proof caveat (default OFF for this host).
    const fetchOpts = isIgLogin
      ? { baseUrl: 'https://graph.instagram.com', versioned: false, signal: execution.signal }
      : graphAuthOpts(execution.signal);
    const fetchImpl = lane?.fetchImpl ?? fixtureFetch;
    const pageOpts = {
      ...(isIgLogin ? { signal: execution.signal } : graphAuthOpts(execution.signal)),
      accessToken: token,
      ...(fetchImpl ? { fetchImpl } : {}),
    };

    // IG-Login (graph.instagram.com) reads the token owner's media at
    // `/me/media` — the OAuth-returned user id is NOT a valid media-node path
    // (live-verified: `/{id}/media` → code 100 subcode 33) — and rejects the
    // `since` param entirely (unsupported → code 100). Media is cursor-only,
    // so full history comes via paging.next; the slice cap bounds volume.
    const igMediaId = isIgLogin ? 'me' : asset.externalId;
    const igParams = isIgLogin ? {} : { since };
    let page =
      i === resume.i && resume.next
        ? await fetchNextPage<PagePost | IgMedia>(resume.next, pageOpts)
        : platform === 'fb'
          ? await listPagePosts(
              asset.externalId,
              token,
              { since },
              { ...fetchOpts, ...(fetchImpl ? { fetchImpl } : {}) },
            )
          : await listIgMedia(igMediaId, token, igParams, {
              ...fetchOpts,
              ...(fetchImpl ? { fetchImpl } : {}),
            });

    for (;;) {
      if (!page.ok) {
        if (scoped && page.error !== 'token_expired')
          return {
            cursor: page.status === 400 || page.status === 404 ? null : job.pageCursor,
            counts,
            retrying: true,
          };
        if (page.error === 'token_expired' && !lane) {
          return {
            cursor: null,
            counts,
            tokenExpired: true,
            expiredConnectionId: asset.connectionId,
          };
        }
        if (lane) return { cursor: job.pageCursor, counts, retrying: true };
        break; // permission/other error on this asset — tolerate, move to next target
      }
      for (const post of page.data ?? []) {
        const mediaType = (post as IgMedia).media_type;
        const postMeta = {
          orgId: ctx.tenantId,
          assetId: asset.id,
          platform,
          permalink: (post as PagePost).permalink_url ?? (post as IgMedia).permalink ?? null,
          caption: (post as PagePost).message ?? (post as IgMedia).caption ?? null,
          mediaType: mediaType ?? null,
          postedAt: parseGraphDate((post as PagePost).created_time ?? (post as IgMedia).timestamp),
          isPromoted: storyIds.has(post.id),
        };
        // Always land the engagement-count fallback — regardless of whether
        // /insights is allowed — so the Posts tab always has rows to show.
        const engagement = fallbackEngagementRows(post, postMeta);
        if (lane) {
          rowsToUpsert.push(...engagement);
          counts.postsProcessed++;
          continue;
        }
        rowsToUpsert.push(...engagement);

        // Record (not mirror — that's the capped pass below) this post's
        // preview url. Cheap, no network: just an upsert of the CDN url +
        // media type, so a later mirror pass has something fresh to fetch.
        // A null pickPreviewUrl (text-only post) lands as status='skipped'.
        await execution.withOwnership((tx) =>
          recordPostMediaInTransaction(tx, {
            orgId: ctx.tenantId,
            platform,
            postId: post.id,
            sourceUrl: pickPreviewUrl({
              media_type: mediaType,
              media_url: (post as IgMedia).media_url,
              thumbnail_url: (post as IgMedia).thumbnail_url,
              full_picture: (post as PagePost).full_picture,
            }),
            mediaType: mediaType ?? null,
          }),
        );

        // IG-Login's instagram_business_basic scope doesn't grant /insights
        // (that needs the FB-Login Business Discovery path) — never call it
        // for this branch; the fallback engagement row above is the only row
        // this pipe produces (spec §7 — same posture as FB's permanently-denied read_insights).
        if (isIgLogin || insightsDenied) {
          counts.metricsSkipped++;
        } else {
          const insights =
            platform === 'fb'
              ? await postInsights(post.id, token, {
                  ...graphAuthOpts(execution.signal),
                  ...(fetchImpl ? { fetchImpl } : {}),
                })
              : await igMediaInsights(
                  post.id,
                  token,
                  mediaType ?? 'IMAGE',
                  graphAuthOpts(execution.signal),
                );
          if (!insights.ok) {
            if (insights.error === 'token_expired') {
              return {
                cursor: null,
                counts,
                tokenExpired: true,
                expiredConnectionId: asset.connectionId,
              };
            }
            counts.metricsDenied++;
            insightsDenied = true;
          } else {
            const { rows } = metricInsightsToRows(insights.data ?? [], {
              ...postMeta,
              postId: post.id,
            });
            rowsToUpsert.push(...rows);
          }
        }
        counts.postsProcessed++;
      }
      if (scoped || counts.postsProcessed >= MAX_POSTS_PER_SLICE) {
        const cursor = cursorAfterPage({
          i,
          targetCount: targets.length,
          nextPage: page.nextCursor,
        });
        if (lane)
          return {
            cursor,
            counts,
            writeFacts: (tx) => upsertPostInsightsInTransaction(tx, rowsToUpsert),
          };
        await upsertPostInsights(execution, rowsToUpsert);
        await markPromotedPosts(execution, storyIds);
        await safeMirrorPendingMedia(ctx, execution, counts, !scoped);
        return {
          cursor,
          counts,
        };
      }
      if (!page.nextCursor) break;
      page = await fetchNextPage<PagePost | IgMedia>(page.nextCursor, pageOpts);
    }
  }
  await upsertPostInsights(execution, rowsToUpsert);
  await markPromotedPosts(execution, storyIds);
  await safeMirrorPendingMedia(ctx, execution, counts, !scoped);
  return { cursor: null, counts };
}

/** mirrorPendingMedia already tolerates its own internal failures (claim/fetch/upload
 *  errors resolve to a `failed` row, not a throw) — this outer guard is the final
 *  backstop so deliverable §6's "never blocks a sync slice" holds even if a mark*
 *  call itself throws (e.g. a DB hiccup writing the failure). */
async function safeMirrorPendingMedia(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  counts: Record<string, number>,
  includeInstagram = true,
): Promise<void> {
  try {
    await mirrorPendingMedia(ctx, execution, counts, includeInstagram);
  } catch (error) {
    if (isMetaOwnershipLost(error) || execution.signal.aborted) throw error;
    /* never fail the posts job over the thumbnail mirror pass */
  }
}

async function syncAds(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  userToken: string,
  assets: MetaAsset[],
  job: MetaSyncJob,
  scopedTokens?: Map<string, string | null>,
): Promise<SliceResult> {
  const targets = assets
    .filter((a) => a.kind === 'ad_account')
    .sort((a, b) => a.externalId.localeCompare(b.externalId));
  const resume = parseResume(job.pageCursor);
  const counts: { adRowsUpserted: number; accountsSkipped: number; skipErrors?: string[] } = {
    adRowsUpserted: 0,
    accountsSkipped: 0,
  };
  const rowsToUpsert: AdInsightInsertRow[] = [];
  const until = computeAdsUntil();

  for (let i = resume.i; i < targets.length; i++) {
    const asset = targets[i];
    const accountToken = scopedTokens ? scopedTokens.get(asset.connectionId) : userToken;
    if (!accountToken) {
      counts.accountsSkipped++;
      continue;
    }
    // A job.since set explicitly (full-history "Sync now") wins over the
    // normal 2-day restatement window computed from the last synced date.
    const since = job.since ?? computeAdsSince(await latestAdInsightDate(ctx, asset.externalId));

    // Ad insights over a multi-year time_range are computed server-side by
    // Meta and can take well past the default 15s (a 36-month full-history
    // pull hit the client abort) — give these calls a longer leash.
    const adTimeout = {
      timeoutMs: 55_000,
      ...(scopedTokens ? { fetchImpl: loopbackMetaFetch() } : {}),
    };
    // Meta rejects large daily×ad-level ranges outright ("Please reduce the
    // amount of data you're asking for", code 1) — chunk into ≤90-day windows.
    // The normal incremental path (≤90d since) is a single window, unchanged.
    const windows = adTimeWindows(since, until);
    const resumedAccount = i === resume.i;
    let w0 = resumedAccount && resume.cs ? windows.findIndex((w) => w.since === resume.cs) : 0;
    if (w0 < 0) w0 = 0;

    for (let w = w0; w < windows.length; w++) {
      let page =
        resumedAccount && w === w0 && resume.next
          ? await fetchNextPage<AdInsightRow>(resume.next, {
              ...graphAuthOpts(execution.signal),
              ...adTimeout,
              accessToken: accountToken,
            })
          : await adInsights(asset.externalId, accountToken, windows[w], {
              ...graphAuthOpts(execution.signal),
              ...adTimeout,
            });

      for (;;) {
        if (!page.ok) {
          if (page.error === 'token_expired') return { cursor: null, counts, tokenExpired: true };
          const priorFails = resumedAccount && resume.cs === windows[w].since ? (resume.f ?? 0) : 0;
          if (priorFails + 1 < MAX_WINDOW_ATTEMPTS) {
            // Transient Graph failure (rate limit, 5xx): park the job at this
            // window and let a later tick retry it. Skipping ahead on first
            // failure is what silently dropped 18 months of history on the
            // 2026-07-05 full sync (rate-limited at the 2024-09-27 window,
            // every later window discarded, job still "succeeded").
            await upsertAdInsights(execution, rowsToUpsert);
            return {
              cursor: serializeResume({ i, cs: windows[w].since, f: priorFails + 1 }),
              counts,
              retrying: true,
            };
          }
          counts.accountsSkipped++;
          // Swallowed per-asset errors have twice hidden real regressions — keep
          // the first few (sanitized upstream by graph-read) in the job counts.
          if ((counts.skipErrors ??= []).length < 3) {
            counts.skipErrors.push(
              `${asset.externalId} ${windows[w].since}: ${page.error ?? `status ${page.status}`}`,
            );
          }
          if (scopedTokens)
            return {
              cursor: serializeResume({ i, cs: windows[w].since }),
              counts,
              failed: true,
            };
          break; // give up on THIS window only — remaining windows still run
        }
        for (const row of page.data ?? []) {
          const insertRow = adInsightRowToInsert(row, {
            orgId: ctx.tenantId,
            adAccountId: asset.externalId,
            currency: asset.currency,
          });
          if (insertRow) {
            rowsToUpsert.push(insertRow);
            counts.adRowsUpserted++;
          }
        }
        if (scopedTokens || counts.adRowsUpserted >= MAX_AD_ROWS_PER_SLICE) {
          await upsertAdInsights(execution, rowsToUpsert);
          return {
            cursor: cursorAfterPage({
              i,
              targetCount: targets.length,
              nextPage: page.nextCursor,
              currentWindow: windows[w].since,
              nextWindow: windows[w + 1]?.since,
            }),
            counts,
          };
        }
        if (!page.nextCursor) break;
        page = await fetchNextPage<AdInsightRow>(page.nextCursor, {
          ...graphAuthOpts(execution.signal),
          ...adTimeout,
          accessToken: accountToken,
        });
      }
    }
  }
  await upsertAdInsights(execution, rowsToUpsert);
  return { cursor: null, counts };
}

async function syncMessages(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  assets: MetaAsset[],
  job: MetaSyncJob,
  tokensByConnection: Map<string, string | null>,
  scope = legacyScope,
): Promise<SliceResult> {
  const scoped = scope.policy.mode !== 'legacy';
  const fixtureFetch = scoped ? loopbackMetaFetch() : undefined;
  const tailOnly = job.kind === 'messages_tail';
  // FB-Login pages carry BOTH Messenger and page-linked-IG conversations; an
  // IG-Login `ig` asset (parentPageId null) carries the account's own IG DMs
  // via graph.instagram.com. `igLogin` flags the latter — its token lives on
  // the connection, its host is unversioned, and its self-id must be fetched.
  const targets = [
    ...assets
      .filter((a) => a.kind === 'page')
      .flatMap((a) => [
        { asset: a, platform: 'messenger' as const, igLogin: false },
        ...(scoped ? [] : [{ asset: a, platform: 'instagram' as const, igLogin: false }]),
      ]),
    ...assets
      .filter((a) => a.kind === 'ig' && !a.parentPageId)
      .map((a) => ({ asset: a, platform: 'instagram' as const, igLogin: true })),
  ].sort((a, b) =>
    (a.asset.externalId + a.platform + a.igLogin).localeCompare(
      b.asset.externalId + b.platform + b.igLogin,
    ),
  );
  const resume = parseResume(job.pageCursor);
  const counts = { conversationsProcessed: 0, messagesInserted: 0, instagramSkipped: 0 };
  // IG-Login self-identity (professional-account id + handle), fetched once per
  // connection — the conversation `from.id` matches this, NOT the asset's
  // external_id (which is the OAuth-flow user id).
  const igSelf = new Map<string, { userId: string; username: string | null }>();

  for (let i = resume.i; i < targets.length; i++) {
    const { asset, platform, igLogin } = targets[i];
    const lane =
      scoped && igLogin
        ? instagramSyncLane(ctx, execution, scope, asset, 'instagram_business_manage_messages')
        : null;
    if (scoped && igLogin && !lane) continue;
    const fetchImpl = lane?.fetchImpl ?? fixtureFetch;
    const providerOptions = fetchImpl ? { fetchImpl } : {};
    const channel = platform === 'messenger' ? 'messenger' : 'instagram';

    let accountId = asset.externalId;
    let pageName = asset.name;
    let token: string | null;
    if (igLogin) {
      token = tokensByConnection.get(asset.connectionId) ?? null;
      if (!token) {
        counts.instagramSkipped++;
        continue;
      }
      let self = igSelf.get(asset.connectionId);
      if (!self) {
        const who = await getIgLoginUser(token, { signal: execution.signal, ...providerOptions });
        if (!who.ok || !who.data) {
          if (who.error === 'token_expired' && !lane)
            return {
              cursor: null,
              counts,
              tokenExpired: true,
              expiredConnectionId: asset.connectionId,
            };
          counts.instagramSkipped++;
          if (scoped) return { cursor: job.pageCursor, counts, retrying: true };
          continue;
        }
        self = who.data;
        igSelf.set(asset.connectionId, self);
      }
      accountId = self.userId;
      pageName = self.username;
    } else {
      token = decryptOrNull(asset.pageTokenCiphertext, asset.pageTokenIv);
      if (!token) continue;
    }
    const nextOpts = {
      ...(igLogin ? { signal: execution.signal } : graphAuthOpts(execution.signal)),
      accessToken: token,
      ...providerOptions,
    };

    let page =
      i === resume.i && resume.next
        ? await fetchNextPage<Conversation>(resume.next, nextOpts)
        : igLogin
          ? await listIgLoginConversations(token, { signal: execution.signal, ...providerOptions })
          : await listConversations(
              asset.externalId,
              token,
              { platform },
              { ...graphAuthOpts(execution.signal), ...providerOptions },
            );

    for (;;) {
      if (!page.ok) {
        if (page.error === 'token_expired' && !lane) {
          return {
            cursor: null,
            counts,
            tokenExpired: true,
            expiredConnectionId: igLogin ? asset.connectionId : undefined,
          };
        }
        // IG conversation read needs manage_messages (until the app is Live +
        // reconnected) — tolerate, Messenger still lands. Any per-target error
        // tolerates the same way.
        if (platform === 'instagram') counts.instagramSkipped++;
        if (scoped)
          return {
            cursor: page.status === 400 || page.status === 404 ? null : job.pageCursor,
            counts,
            retrying: true,
          };
        break;
      }
      const ingestRows: IngestRow[] = [];
      for (const rawConvo of page.data ?? []) {
        // IG-Login pages (initial AND every fetchNextPage) come back in the raw
        // `username` shape; normalize to `name` so toMetaIngestRow resolves the
        // customer handle. Idempotent, so FB-Login convos could pass through too
        // — but they already carry `name`, so only pay it for igLogin.
        const convo = igLogin
          ? normalizeIgConvo(rawConvo as Parameters<typeof normalizeIgConvo>[0])
          : rawConvo;
        for (const msg of convo.messages?.data ?? []) {
          const row = toMetaIngestRow({
            message: msg,
            participants: convo.participants,
            pageExternalId: accountId,
            channel,
            pageName,
          });
          if (row) ingestRows.push(row);
        }
        counts.conversationsProcessed++;
      }
      if (ingestRows.length > 0) {
        if (lane)
          return {
            cursor: tailOnly
              ? null
              : cursorAfterPage({ i, targetCount: targets.length, nextPage: page.nextCursor }),
            counts,
            writeFacts: async (tx) => {
              // The scoped IG source is not admitted to the derived-data outbox.
              const inserted = await insertMessagesInOwnedTransaction(
                tx,
                ctx.tenantId,
                null,
                ingestRows,
              );
              counts.messagesInserted += inserted.accepted;
            },
          };
        const inserted = await execution.withOwnership((tx) =>
          insertMessagesInOwnedTransaction(tx, ctx.tenantId, null, ingestRows),
        );
        const completed = await completeOwnedMessageInsert(ctx.tenantId, ingestRows, inserted);
        counts.messagesInserted += completed.accepted;
      }
      // The freshness lane samples the newest Graph page for every connected
      // account and finishes. Historical pagination continues independently
      // in the durable `messages` job.
      if (tailOnly) break;
      if (scoped || counts.conversationsProcessed >= MAX_CONVERSATIONS_PER_SLICE) {
        return {
          cursor: cursorAfterPage({ i, targetCount: targets.length, nextPage: page.nextCursor }),
          counts,
        };
      }
      if (!page.nextCursor) break;
      page = await fetchNextPage<Conversation>(page.nextCursor, nextOpts);
    }
  }
  return { cursor: null, counts };
}

// ---------------------------------------------------------------------------
// Connection helpers (token expiry — spec §6 "Token expiry check first")
// ---------------------------------------------------------------------------

/** Every non-revoked connection for the org — an org can have an FLB one, an IG-Login one, or both. */
async function getUsableConnections(ctx: CoreCtx): Promise<MetaConnection[]> {
  const all = await listConnections(ctx);
  return all.filter((c) => c.status !== 'revoked');
}

/**
 * ads/messages only ever read `page`/`ad_account` assets, which only an FLB
 * (`flb`/`system_user`) connection can own — an IG-Login connection never has
 * ad accounts or Page conversations. Pick the FLB-kind connection explicitly
 * so an org running both kinds doesn't have "first non-revoked wins"
 * silently hand these jobs the IG-Login connection and see zero ad accounts
 * / conversations (the bug flagged in spec 2026-07-05-instagram-login-integration §7).
 */
function pickFlbConnection(connections: MetaConnection[]): MetaConnection | null {
  return connections.find((c) => c.kind !== 'ig_login') ?? connections[0] ?? null;
}

function classifyExpiry(tokenExpiresAt: Date | null): 'ok' | 'expiring' | 'expired' {
  if (!tokenExpiresAt) return 'ok'; // business system-user tokens are usually never-expiring (spec §6 LIVE FACTS)
  const msLeft = tokenExpiresAt.getTime() - Date.now();
  if (msLeft < 0) return 'expired';
  if (msLeft < 7 * 24 * 60 * 60_000) return 'expiring';
  return 'ok';
}

function capturedConnectionWhere(tenantId: string, connection: MetaConnection) {
  const updatedAtEnd = new Date(connection.updatedAt.getTime() + 1);
  const expiresAtEnd = connection.tokenExpiresAt
    ? new Date(connection.tokenExpiresAt.getTime() + 1)
    : null;
  return and(
    eq(metaConnections.id, connection.id),
    eq(metaConnections.orgId, tenantId),
    gte(metaConnections.updatedAt, connection.updatedAt),
    lt(metaConnections.updatedAt, updatedAtEnd),
    eq(metaConnections.status, connection.status),
    connection.tokenCiphertext === null
      ? isNull(metaConnections.tokenCiphertext)
      : eq(metaConnections.tokenCiphertext, connection.tokenCiphertext),
    connection.tokenIv === null
      ? isNull(metaConnections.tokenIv)
      : eq(metaConnections.tokenIv, connection.tokenIv),
    connection.tokenExpiresAt === null
      ? isNull(metaConnections.tokenExpiresAt)
      : and(
          gte(metaConnections.tokenExpiresAt, connection.tokenExpiresAt),
          lt(metaConnections.tokenExpiresAt, expiresAtEnd!),
        ),
    ne(metaConnections.status, 'revoked'),
  );
}

async function markConnectionStatus(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  connection: MetaConnection,
  status: 'expiring' | 'expired',
): Promise<MetaConnection | null> {
  return execution.withOwnership(async (tx) => {
    const [updated] = await tx
      .update(metaConnections)
      .set({ status, updatedAt: sql`date_trunc('milliseconds', clock_timestamp())` })
      .where(capturedConnectionWhere(ctx.tenantId, connection))
      .returning();
    if (updated) return updated;
    const [canonical] = await tx
      .select()
      .from(metaConnections)
      .where(and(eq(metaConnections.id, connection.id), eq(metaConnections.orgId, ctx.tenantId)))
      .limit(1);
    return canonical ?? null;
  });
}

/**
 * Publish provider-returned credentials only if the connection still matches
 * the snapshot used for that provider request. A user revocation or another
 * job's refresh wins and is returned as canonical state without being overwritten.
 */
export async function publishRefreshedConnectionToken(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  connection: MetaConnection,
  refreshed: Pick<MetaConnection, 'tokenCiphertext' | 'tokenIv' | 'tokenExpiresAt'>,
): Promise<MetaConnection | null> {
  return execution.withOwnership(async (tx) => {
    const [updated] = await tx
      .update(metaConnections)
      .set({
        ...refreshed,
        status: 'active',
        updatedAt: sql`date_trunc('milliseconds', clock_timestamp())`,
      })
      .where(capturedConnectionWhere(ctx.tenantId, connection))
      .returning();
    if (updated) return updated;
    const [canonical] = await tx
      .select()
      .from(metaConnections)
      .where(and(eq(metaConnections.id, connection.id), eq(metaConnections.orgId, ctx.tenantId)))
      .limit(1);
    return canonical?.status === 'revoked' ? null : (canonical ?? null);
  });
}

/**
 * IG-Login tokens always expire (~60 days, unlike FLB's usually-never-expiring
 * business system-user token) and must be actively refreshed before expiry —
 * Meta rejects a refresh once the token has actually expired (re-auth from
 * scratch is the only path then, same as FLB's `expired` status today). Wired
 * into the existing tick cadence at the `classifyExpiry` "expiring" (<7d)
 * threshold — no new scheduled job (spec §7 "Token refresh hook").
 */
async function refreshIgConnectionToken(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  connection: MetaConnection,
): Promise<MetaConnection | null> {
  const token = decryptOrNull(connection.tokenCiphertext, connection.tokenIv);
  if (!token) return null;
  const refreshed = await refreshIgToken({ token }, { signal: execution.signal });
  if (!refreshed.ok || !refreshed.data?.access_token) return null;
  const { ciphertext, iv } = encrypt(refreshed.data.access_token);
  const tokenExpiresAt = refreshed.data.expires_in
    ? new Date(Date.now() + refreshed.data.expires_in * 1000)
    : connection.tokenExpiresAt;
  return publishRefreshedConnectionToken(ctx, execution, connection, {
    tokenCiphertext: ciphertext,
    tokenIv: iv,
    tokenExpiresAt,
  });
}

/** Cross-org: orgs with a non-revoked Meta connection — feeds the tick's enqueue-if-stale sweep. */
export async function listConnectedOrgIds(): Promise<string[]> {
  const db = getCoreDb();
  const rows = (await db.execute(
    sql`select distinct org_id from meta_connections where status != 'revoked'`,
  )) as unknown as Array<{
    org_id: string;
  }>;
  return rows.map((r) => r.org_id);
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export type MetaSyncOutcome =
  'advanced' | 'succeeded' | 'retrying' | 'skipped' | 'failed' | 'paused';

export async function metaSyncEligibility(ctx: CoreCtx, runtime: InstagramRuntime | null) {
  const policy = await readInstagramPolicy(ctx, runtime);
  if (policy.mode === 'legacy') return null;
  return readMetaSyncTargets(ctx, policy);
}

/** Manual and cron admission both recheck eligible work under the Off lock. */
export async function enqueueEligibleMetaSync(
  ctx: CoreCtx,
  runtime: InstagramRuntime | null,
  kind: SyncKind,
  since: string,
  request: 'manual' | 'scheduled',
): Promise<MetaSyncJob | null> {
  const policy = await readInstagramPolicy(ctx, runtime);
  if (policy.mode === 'legacy') return enqueueJob(ctx, kind, { since });
  return withLockedInstagramPolicy(ctx, runtime, async (tx, current) => {
    if (current.mode === 'legacy') return null;
    const now = new Date();
    const targets = await readMetaSyncTargetsInTransaction(tx, ctx.tenantId, current, now);
    if (
      !targets.some(
        (target) => target.kind === kind && (request === 'manual' || targetDue(target, now)),
      )
    )
      return null;
    const [created] = await tx
      .insert(metaSyncJobs)
      .values({
        orgId: ctx.tenantId,
        kind,
        since,
        status: 'queued',
        pageCursor: request === 'manual' ? META_MANUAL_TARGET_RUN : null,
      })
      .onConflictDoNothing()
      .returning();
    if (created) return created;
    const [active] = await tx
      .select()
      .from(metaSyncJobs)
      .where(
        and(
          eq(metaSyncJobs.orgId, ctx.tenantId),
          eq(metaSyncJobs.kind, kind),
          sql`${metaSyncJobs.status} in ('queued', 'running')`,
        ),
      );
    return active ?? null;
  });
}

function scopedTargetWindow(job: MetaSyncJob, target: MetaSyncTarget) {
  const previous = target.progress;
  const requestedSince = job.since ?? defaultSinceDate();
  // A portable cursor has an exact binding, policy revision and original date
  // window. A changed revision safely replays that window with idempotent writes.
  if (
    previous &&
    (previous.cursor || previous.retryPending) &&
    !(job.pageCursor === META_MANUAL_TARGET_RUN && requestedSince < previous.windowSince)
  ) {
    const sameBinding =
      previous.bindingVersion === target.bindingVersion &&
      previous.policyRevision === target.revision;
    return { since: previous.windowSince, pageCursor: sameBinding ? previous.cursor : null };
  }
  if (previous?.completedAt && job.pageCursor !== META_MANUAL_TARGET_RUN) {
    const overlapSince = defaultSinceDate(2, previous.completedAt);
    return {
      since: overlapSince > requestedSince ? overlapSince : requestedSince,
      pageCursor: null,
    };
  }
  return { since: requestedSince, pageCursor: null };
}

async function runScopedTarget(
  ctx: CoreCtx,
  execution: MetaJobExecution,
  job: MetaSyncJob,
  scope: InstagramJobScope,
  target: MetaSyncTarget,
): Promise<SliceResult> {
  const { asset, connection } = target;
  if (classifyExpiry(connection.tokenExpiresAt) === 'expired' || connection.status === 'expired')
    return { cursor: job.pageCursor, counts: {}, tokenExpired: true };
  const token = decryptOrNull(connection.tokenCiphertext, connection.tokenIv);
  const pageCredential = asset.kind === 'page';
  if (pageCredential ? !decryptOrNull(asset.pageTokenCiphertext, asset.pageTokenIv) : !token)
    return { cursor: job.pageCursor, counts: {}, tokenExpired: true };
  const tokens = new Map([[connection.id, token]]);
  if (target.kind === 'posts') return syncPosts(ctx, execution, job, [asset], '', tokens, scope);
  if (target.kind === 'ads') return syncAds(ctx, execution, '', [asset], job, tokens);
  return syncMessages(ctx, execution, [asset], job, tokens, scope);
}

async function runScopedMetaJob(
  ctx: CoreCtx,
  jobId: string,
  runtime: InstagramRuntime | null,
  sweepStartedAt?: Date,
): Promise<MetaSyncOutcome> {
  const admitted = await withLockedInstagramPolicy(ctx, runtime, async (tx, policy) => {
    if (policy.mode === 'legacy') return null;
    const candidate = await readScopedMetaJob(tx, ctx.tenantId, jobId);
    if (!candidate) return null;
    const now = new Date();
    const targets = await readMetaSyncTargetsInTransaction(tx, ctx.tenantId, policy, now);
    const [target, ...remaining] = pendingMetaTargets(targets, candidate, sweepStartedAt ?? now);
    // Off-only work never increments the lease generation, even when the Off
    // commit happened after the cron lane list was assembled.
    if (!target) return { paused: true } as const;
    const job = await claimMetaJobInTransaction(tx, ctx.tenantId, jobId, randomUUID());
    if (!job) return null;
    return { paused: false, policy, target, hasMore: remaining.length > 0, job } as const;
  });
  if (!admitted) return 'skipped';
  if (admitted.paused) return 'paused';
  const { job, policy, hasMore } = admitted;
  const lease = leaseFor(job);
  const execution = startMetaJobExecution(ctx, job, lease);
  try {
    const target =
      admitted.target.revision !== null && runtime
        ? await refreshSelectedInstagram(ctx, runtime, execution, admitted.target)
        : admitted.target;
    const scope = {
      policy,
      runtime,
      connections: new Map([[target.connection.id, target.connection]]),
    };
    const window = scopedTargetWindow(job, target);
    const ownedTarget =
      target.revision === null
        ? null
        : instagramSyncLane(
            ctx,
            execution,
            scope,
            target.asset,
            target.kind === 'posts'
              ? 'instagram_business_basic'
              : 'instagram_business_manage_messages',
          );
    if (target.revision !== null && !ownedTarget) throw new InstagramLanePaused();
    const result = await runScopedTarget(ctx, execution, { ...job, ...window }, scope, target);
    const retryPending = Boolean(result.retrying || result.tokenExpired || result.failed);
    const complete = !result.cursor && !retryPending;
    const advanced =
      complete ||
      (!retryPending &&
        (target.kind === 'ads'
          ? result.cursor !== null && hasAdsCursorProgress(window.pageCursor, result.cursor)
          : result.cursor !== window.pageCursor));
    const queued = hasMore || !complete;
    const persistTarget = async (tx: CoreTx) => {
      if (!ownedTarget) {
        if (execution.signal.aborted || !(await liveMetaJob(tx, lease, 'update')))
          throw new InstagramLanePaused();
        const current = await readMetaSyncTargetsInTransaction(tx, ctx.tenantId, policy);
        if (
          !current.some(
            (item) => item.key === target.key && item.bindingVersion === target.bindingVersion,
          )
        )
          throw new InstagramLanePaused();
      }
      const previous = target.progress;
      await result.writeFacts?.(tx);
      const progress = {
        jobId,
        windowSince: window.since,
        bindingVersion: target.bindingVersion,
        cursor: result.cursor,
        policyRevision: target.revision,
        retryPending,
        attemptedAt: sql`clock_timestamp()`,
        advancedAt: advanced ? sql`clock_timestamp()` : (previous?.advancedAt ?? null),
        completedAt: complete ? sql`clock_timestamp()` : (previous?.completedAt ?? null),
        completedRevision: complete ? target.revision : (previous?.completedRevision ?? null),
      };
      await tx
        .insert(metaSyncTargetProgress)
        .values({
          orgId: ctx.tenantId,
          kind: target.kind,
          targetKey: target.key,
          ...progress,
        })
        .onConflictDoUpdate({
          target: [
            metaSyncTargetProgress.orgId,
            metaSyncTargetProgress.kind,
            metaSyncTargetProgress.targetKey,
          ],
          set: progress,
        });
      const updated = await settleMetaJobInTransaction(tx, lease, {
        status: queued ? 'queued' : 'succeeded',
        countsDelta: result.counts,
      });
      if (!updated) throw new InstagramLanePaused();
    };
    if (ownedTarget) await ownedTarget.withOwnership(persistTarget);
    else await withOrgCore(ctx, persistTarget);
    if (target === admitted.target) {
      if (ownedTarget && result.counts.messagesInserted) await bustMessageCaches(ctx.tenantId);
      await bustSocialsCache(ctx.tenantId);
    }
    if (result.tokenExpired || result.failed) return 'failed';
    if (!queued) return 'succeeded';
    return advanced ? 'advanced' : 'retrying';
  } catch (error) {
    if (isMetaOwnershipLost(error) || execution.signal.aborted) return 'skipped';
    if (error instanceof InstagramLanePaused || error instanceof InstagramRefreshDeferred) {
      const parked = await settleJob(ctx, lease, { status: 'queued' });
      if (!parked) return 'skipped';
      return error instanceof InstagramRefreshDeferred ? 'retrying' : 'paused';
    }
    return (await settleJob(ctx, lease, {
      status: 'failed',
      error: sanitizeError(error) || 'sync failed',
    }))
      ? 'failed'
      : 'skipped';
  } finally {
    await execution.stop();
  }
}

/** Claim `jobId` and report what the generation-owned slice actually committed. */
export async function runJob(
  ctx: CoreCtx,
  jobId: string,
  runtime: InstagramRuntime | null = null,
  sweepStartedAt?: Date,
): Promise<MetaSyncOutcome> {
  const policy = await readInstagramPolicy(ctx, runtime);
  if (policy.mode !== 'legacy') return runScopedMetaJob(ctx, jobId, runtime, sweepStartedAt);
  const ownerId = randomUUID();
  let job = await claimJob(ctx, jobId, ownerId);
  if (!job) return 'skipped';
  const lease = leaseFor(job);
  const execution = startMetaJobExecution(ctx, job, lease);
  const failJob = async (error: string): Promise<MetaSyncOutcome> => {
    const settled = await settleJob(ctx, lease, { status: 'failed', error });
    return settled ? 'failed' : 'skipped';
  };
  try {
    const candidates = await getUsableConnections(ctx);
    if (!candidates.length) return await failJob('no meta connection');

    // Each connection ages independently. Every status/token write compares
    // the exact snapshot read here, so another job kind or a user disconnect wins.
    const usable: MetaConnection[] = [];
    for (let connection of candidates) {
      let expiry = classifyExpiry(connection.tokenExpiresAt);
      if (expiry === 'expired') {
        const canonical = await markConnectionStatus(ctx, execution, connection, 'expired');
        if (!canonical || canonical.status === 'revoked' || canonical.status === 'expired')
          continue;
        connection = canonical;
        expiry = classifyExpiry(connection.tokenExpiresAt);
        if (expiry === 'expired') continue;
      }
      if (expiry === 'expiring') {
        const refreshed =
          connection.kind === 'ig_login'
            ? await refreshIgConnectionToken(ctx, execution, connection)
            : null;
        if (refreshed) connection = refreshed;
        else {
          // This is also the canonical reload after a refresh CAS loss. Run it
          // even when our captured status was already `expiring`: a user may
          // have revoked the connection while the provider call was in flight.
          const canonical = await markConnectionStatus(ctx, execution, connection, 'expiring');
          if (!canonical || canonical.status === 'revoked' || canonical.status === 'expired') {
            continue;
          }
          connection = canonical;
        }
      }
      usable.push(connection);
    }
    if (usable.length === 0) return await failJob('token_expired');

    // Jobs are org+kind scoped; posts can span FLB and IG-Login connections.
    const assets = (await listAssets(ctx)).filter(
      (asset) => asset.enabled && usable.some((connection) => connection.id === asset.connectionId),
    );
    const tokensByConnection = new Map<string, string | null>();
    for (const connection of usable) {
      tokensByConnection.set(
        connection.id,
        decryptOrNull(connection.tokenCiphertext, connection.tokenIv),
      );
    }

    const primary = pickFlbConnection(usable);
    let primaryToken = '';
    if (job.kind === 'ads' || job.kind === 'posts') {
      const decrypted = primary ? (tokensByConnection.get(primary.id) ?? null) : null;
      if (decrypted) primaryToken = decrypted;
      else if (job.kind === 'ads') return await failJob('token decrypt failed');
    }

    let result: SliceResult;
    if (job.kind === 'posts')
      result = await syncPosts(ctx, execution, job, assets, primaryToken, tokensByConnection);
    else if (job.kind === 'ads') result = await syncAds(ctx, execution, primaryToken, assets, job);
    else if (job.kind === 'messages' || job.kind === 'messages_tail')
      result = await syncMessages(ctx, execution, assets, job, tokensByConnection);
    else return await failJob(`unknown job kind: ${job.kind}`);

    if (result.tokenExpired) {
      const expiredId = result.expiredConnectionId ?? primary?.id;
      const expired = usable.find((connection) => connection.id === expiredId);
      if (expired) await markConnectionStatus(ctx, execution, expired, 'expired');
      return await failJob('token_expired');
    }

    const settled = await settleJob(ctx, lease, {
      status: result.cursor ? 'queued' : 'succeeded',
      pageCursor: result.cursor,
      countsDelta: result.counts,
    });
    if (!settled) return 'skipped';
    await bustSocialsCache(ctx.tenantId);
    if (!result.cursor) return 'succeeded';
    if (result.retrying) return 'retrying';
    const progressed =
      job.kind === 'ads'
        ? hasAdsCursorProgress(job.pageCursor, result.cursor)
        : result.cursor !== job.pageCursor;
    return progressed ? 'advanced' : 'retrying';
  } catch (error) {
    if (isMetaOwnershipLost(error) || execution.signal.aborted) return 'skipped';
    return await failJob(sanitizeError(error) || 'sync failed');
  } finally {
    await execution.stop();
  }
}
