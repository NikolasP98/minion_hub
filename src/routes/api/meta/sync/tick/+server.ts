import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { getCoreDb } from '$server/db/pg-client';
import {
  enqueueJob,
  findDueJobs,
  getLatestSucceededJob,
  pruneTerminalTailJobs,
} from '$server/services/meta/meta-sync-jobs.service';
import {
  defaultSinceDate,
  enqueueEligibleMetaSync,
  listConnectedOrgIds,
  metaSyncEligibility,
  runJob,
  type MetaSyncOutcome,
} from '$server/services/meta/meta-sync.service';
import { SYNC_STALE_ALERT_MS, tickStatus } from '$server/services/meta/meta-sync-cursor';
import { instagramWorkerRuntime } from '$server/services/meta/instagram-request';
import {
  META_SYNC_KINDS,
  targetDue,
  type MetaSyncTarget,
} from '$server/services/meta/meta-sync-targets';

const STALE_ENQUEUE_MS = 6 * 60 * 60_000; // spec §6: re-enqueue a kind once its last success is >6h old
/**
 * The tail lane is topped up on EVERY tick, so message freshness equals the
 * scheduler period for this route (netcup crontab in production). Tightening
 * freshness is a scheduling change, not a code change; no staleness constant
 * here can beat the scheduler period.
 */
const MESSAGE_TAIL_STALE_MS = 0;
/** Up to one cheap tail slice per org with a non-revoked Meta connection,
 * capped at 24 orgs per tick.
 * Backlog slices are orders of magnitude more expensive (up to 150 posts / 100
 * conversations / 90 ad rows each, run sequentially in this one request), so
 * that lane stays at a small fixed cap no matter how many orgs connect — it is
 * catch-up work, not latency-sensitive. */
const TAIL_CLAIM_MIN = 3;
const TAIL_CLAIM_MAX = 24;
const BACKLOG_CLAIM_LIMIT = 3;

/**
 * GET/POST /api/meta/sync/tick — cron entrypoint (Vercel Cron only ever sends
 * GET; POST is accepted too so a manual curl/netcup crontab line matches the
 * other tick routes' Bearer $CRON_SECRET convention). Wire on netcup with the
 * same crontab shape as the other tick lines (memory: hub-netcup-cron-ticks).
 * This path is in the hooks.server.ts unauth allowlist (WP3) — required or it
 * 401s before this handler runs.
 *
 * Two phases, each per-job/per-org isolated so one failure never 500s the tick:
 * 1. enqueue-if-stale — for every org with a live Meta connection, top up any
 *    sync kind whose last SUCCESS is stale (or has never run).
 * 2. claim + advance a bounded number of due jobs (queued, or running past the
 *    staleness window) across all orgs, one bounded slice each.
 */
const handle: RequestHandler = async ({ request, platform }) => {
  const secret = env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) throw error(401);
  const runtime = instagramWorkerRuntime(platform);

  const since = defaultSinceDate();
  const orgIds = await listConnectedOrgIds();
  const pausedOrgIds: string[] = [];
  const pausedKinds: Array<{ orgId: string; kind: string }> = [];
  const scopedOrgs = new Set<string>();
  let enqueued = 0;
  const staleBefore: Array<{ orgId: string; kind: string }> = [];
  for (const orgId of orgIds) {
    const ctx = { db: getCoreDb(), tenantId: orgId };
    const targets = await metaSyncEligibility(ctx, runtime);
    if (targets) {
      scopedOrgs.add(orgId);
      if (!targets.length) pausedOrgIds.push(orgId);
    }
    for (const kind of META_SYNC_KINDS) {
      try {
        if (targets) {
          const eligible = targets.filter((target) => target.kind === kind);
          if (!eligible.length) pausedKinds.push({ orgId, kind });
          const now = new Date();
          if (
            eligible.some((target) => targetDue(target, now)) &&
            (await enqueueEligibleMetaSync(ctx, runtime, kind, since, 'scheduled'))
          )
            enqueued++;
          continue;
        }
        const latest = await getLatestSucceededJob(ctx, kind);
        const ageMs = latest?.finishedAt
          ? Date.now() - new Date(latest.finishedAt).getTime()
          : Number.POSITIVE_INFINITY;
        const staleAfter = kind === 'messages_tail' ? MESSAGE_TAIL_STALE_MS : STALE_ENQUEUE_MS;
        // Never-succeeded (Infinity) is a fresh connection, not a stall.
        if (Number.isFinite(ageMs) && ageMs > SYNC_STALE_ALERT_MS)
          staleBefore.push({ orgId, kind });
        if (ageMs > staleAfter) {
          await enqueueJob(ctx, kind, { since });
          enqueued++;
        }
      } catch (e) {
        console.error('[meta-sync] tick enqueue-if-stale failed', orgId, kind, e);
      }
    }
  }

  const due = await findDueJobs(
    Math.min(TAIL_CLAIM_MAX, Math.max(TAIL_CLAIM_MIN, orgIds.length)),
    BACKLOG_CLAIM_LIMIT,
    pausedOrgIds,
    pausedKinds,
  );
  const results: Array<{
    jobId: string;
    orgId: string;
    kind: string;
    ok: boolean;
    outcome: MetaSyncOutcome;
    error?: string;
  }> = [];
  for (const { jobId, orgId, kind, sweepStartedAt } of due) {
    const ctx = { db: getCoreDb(), tenantId: orgId };
    try {
      const scopedTail = scopedOrgs.has(orgId) && kind === 'messages_tail';
      const run = () =>
        scopedTail ? runJob(ctx, jobId, runtime, sweepStartedAt) : runJob(ctx, jobId, runtime);
      let outcome = await run();
      // Every claim in this tail sweep uses the same database cutoff, so a
      // completed sibling can become due next tick without reopening here.
      if (scopedTail) {
        for (let slice = 1; slice < 4 && outcome === 'advanced'; slice++) {
          outcome = await run();
        }
      }
      results.push({
        jobId,
        orgId,
        kind,
        ok: outcome === 'succeeded' || outcome === 'advanced',
        outcome,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'tick job failed';
      console.error('[meta-sync] tick runJob failed', jobId, e);
      results.push({ jobId, orgId, kind, ok: false, outcome: 'failed', error: msg });
    }
  }
  let pruned = 0;
  try {
    pruned = await pruneTerminalTailJobs();
  } catch (e) {
    console.error('[meta-sync] tail job retention failed', e);
  }
  // Health uses the post-slice read for the same org/kind. Another invocation can
  // clear that warning without changing this invocation's skipped outcome.
  const pausedAfterClaim = new Set(
    results.filter(({ outcome }) => outcome === 'paused').map(({ orgId }) => orgId),
  );
  const stale: string[] = [];
  for (const { orgId, kind } of staleBefore) {
    if (pausedAfterClaim.has(orgId)) continue;
    try {
      const latest = await getLatestSucceededJob({ db: getCoreDb(), tenantId: orgId }, kind);
      const at = latest?.finishedAt ? new Date(latest.finishedAt).getTime() : 0;
      if (Date.now() - at > SYNC_STALE_ALERT_MS) stale.push(`${orgId}:${kind}`);
    } catch {
      stale.push(`${orgId}:${kind}`);
    }
  }
  for (const orgId of scopedOrgs) {
    const targets = await metaSyncEligibility({ db: getCoreDb(), tenantId: orgId }, runtime);
    for (const target of targets ?? []) {
      if (targetStillStale(target, Date.now())) stale.push(`${orgId}:${target.kind}:${target.key}`);
    }
  }
  return json(
    {
      enqueued,
      claimed: results.length,
      pruned,
      results,
      stale,
      ...(pausedOrgIds.length ? { pausedOrgIds } : {}),
    },
    { status: tickStatus(results, stale) },
  );
};

function targetStillStale(target: MetaSyncTarget, now: number) {
  const lastActivity = target.progress?.advancedAt ?? target.progress?.completedAt;
  return Boolean(lastActivity && now - lastActivity.getTime() > SYNC_STALE_ALERT_MS);
}

export const GET = handle;
export const POST = handle;
