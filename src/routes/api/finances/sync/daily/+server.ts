import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { getCoreDb } from '$server/db/pg-client';
import {
  enqueueJob,
  getJobById,
  listEnabledSources,
} from '$server/services/finance-sync-jobs.service';
import { isSusiiEnabled } from '$server/services/finance-availability';
import { advanceJob } from '$server/services/finance-sync.service';
import { reconcileParties } from '$server/services/party.service';
import { gatewayCall } from '$lib/server/gateway-rpc';
import { hubBaseUrl } from '$server/config/urls';

const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MONITOR_WEBHOOK_TIMEOUT_MS = 5_000;

/**
 * Shout when the daily money sync fails. `advanceJob` deliberately swallows its
 * error (finance-sync.service.ts — catch → commitSyncStep({ error })), so a broken
 * provider only ever lands in a `fin_sync_jobs` row nobody reads: in Aug 2026
 * SUSII rejected our login for 14 consecutive days and the finances screens
 * served stale money data the whole time, unnoticed. Reads the job back rather
 * than relying on a throw, so it stays correct if that swallow ever changes.
 *
 * Delivery reuses the same `channels.send` primitive notif.service uses, but
 * deliberately NOT the notif_rules engine: that path only fires if a rule row
 * exists AND the org has rules enabled AND /api/notifications/tick is actually
 * scheduled. `notif_rules` is empty in prod (checked 2026-08-12) and that tick
 * is netcup-wired rather than a vercel.json cron, so it has more ways to be
 * silently off than the failure it would report. This route is itself a
 * vercel.json cron and ran every day right through the outage.
 *
 * ponytail: no dedup — a broken money pipeline earns one message per day until
 * it is fixed. Add state only if a real incident proves that is noise.
 */
async function alertSyncFailure(orgId: string, provider: string, reason: string): Promise<void> {
  if (
    provider === 'susii' &&
    !(await isSusiiEnabled({ db: getCoreDb(), tenantId: orgId }).catch(() => false))
  )
    return;
  const to = env.FINANCE_ALERT_TO;
  const channel = env.FINANCE_ALERT_CHANNEL;
  if (!to || !channel) {
    console.error('[finance-sync] daily FAILED and no alert configured', {
      orgId,
      provider,
      reason,
    });
  } else {
    try {
      await gatewayCall('channels.send', {
        channel,
        to,
        text: `⚠️ Finance sync failed — org ${orgId}, provider ${provider}\n${reason}\n\nFinance data is now stale. Check /finances/settings.`,
      });
    } catch (e) {
      console.error('[finance-sync] daily alert delivery failed', orgId, e);
    }
  }
  await postFactoryMonitor(orgId, provider, reason);
}

/**
 * Mirror the same failure to the factory's `/hooks/monitor` intake so a dead
 * money sync files a maintenance-lane proposal, not just a channel message
 * nobody's watching. Independent of the channels.send path above — both fire
 * on every failure when configured. Inert (no-op) unless both
 * FINANCE_ALERT_WEBHOOK_URL and FINANCE_ALERT_WEBHOOK_TOKEN are set, so
 * current behavior is unchanged for any deployment that hasn't opted in.
 *
 * Alert delivery is best-effort and must never hold up the cron: bounded with
 * AbortSignal.timeout so an unresponsive monitor endpoint can't stall this
 * serial per-org loop until Vercel kills the function.
 */
async function postFactoryMonitor(orgId: string, provider: string, reason: string): Promise<void> {
  const url = env.FINANCE_ALERT_WEBHOOK_URL;
  const token = env.FINANCE_ALERT_WEBHOOK_TOKEN;
  if (!url || !token) return;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        source: 'finance-sync',
        title: `Finance sync failed — org ${orgId}, provider ${provider}`,
        fingerprint: `finance-sync:${orgId}:${provider}`,
        url: `${hubBaseUrl()}/finances/settings`,
        detail: reason,
      }),
      signal: AbortSignal.timeout(MONITOR_WEBHOOK_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error('[finance-sync] factory monitor webhook rejected', orgId, provider, res.status);
    }
  } catch (e) {
    console.error('[finance-sync] factory monitor webhook failed', orgId, provider, e);
  }
}

/**
 * GET /api/finances/sync/daily — external-scheduler entrypoint (run once/day, 3am).
 * Queues all enabled sources, then advances SUNAT first with a one-week window
 * and Susii from its watermark. The follow-up resumes a saved cursor. A SUNAT
 * job that never started has no saved window, so the follow-up uses its watermark.
 * Authentication uses the same Authorization bearer secret as /tick.
 */
export const GET: RequestHandler = async ({ request }) => {
  const secret = env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) throw error(401);

  const sources = await listEnabledSources();
  const ready: Array<{ orgId: string; provider: string; jobId: string }> = [];
  const queueFailures: Array<{ orgId: string; provider: string; reason: string }> = [];
  let started = 0;

  // Persist every job before any provider call can exhaust the invocation.
  for (const source of sources) {
    const ctx = { db: getCoreDb(), tenantId: source.orgId };
    try {
      const job = await enqueueJob(ctx, source.provider);
      ready.push({ ...source, jobId: job.id });
    } catch (e) {
      queueFailures.push({ ...source, reason: e instanceof Error ? e.message : String(e) });
    }
  }

  // A slow Susii pull must not come before any SUNAT import.
  ready.sort((a, b) => Number(b.provider === 'sunat-sire') - Number(a.provider === 'sunat-sire'));
  let failed = queueFailures.length;
  for (const s of ready) {
    const ctx = { db: getCoreDb(), tenantId: s.orgId };
    let failure: string | undefined;
    try {
      await advanceJob(ctx, s.jobId, { budgetMs: 50_000, recentWindowMs: ONE_WEEK_MS });
      const finished = await getJobById(ctx, s.jobId);
      if (finished?.status === 'failed') {
        failure = finished.error ?? 'unknown error';
      } else {
        // Susii links customers at successful job completion, including tick.
        if (s.provider !== 'susii') {
          try {
            await reconcileParties(ctx);
          } catch (e) {
            console.error('[finance-sync] daily reconcileParties failed', s.orgId, e);
          }
        }
        started++;
      }
    } catch (e) {
      console.error('[finance-sync] daily advanceJob failed', s.orgId, s.provider, e);
      failure = e instanceof Error ? e.message : String(e);
    }
    if (failure !== undefined) {
      failed++;
      // Deliver the alert before another import can use up the invocation.
      await alertSyncFailure(s.orgId, s.provider, failure);
    }
  }
  for (const { orgId, provider, reason } of queueFailures) {
    await alertSyncFailure(orgId, provider, reason);
  }
  return json({ started, failed });
};
