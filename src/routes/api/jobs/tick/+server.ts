import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { runTick } from '$server/services/bg-runtime';
import { evaluateInboxRules } from '$server/services/inbox/evaluate';
import { runDoorFollowUps } from '$server/services/doors-followup.service';
import { reapStaleSends } from '$server/services/stale-sends.service';
import { runBookingLifecycleClock } from '$server/services/booking-lifecycle-clock.service';
// Importing the service registers its bg-runtime handler (side effect).
import '$server/services/groupchat.service';
import '$server/services/brains.service';
import '$server/services/brain-corpus-jobs.service';
import '$server/services/brain-business-corpus-jobs.service';
import '$server/services/finance-statements.service';
import '$server/services/stock-work-jobs.service';

/**
 * GET /api/jobs/tick — cron entrypoint for the GLOBAL background-job runtime.
 * Bearer $CRON_SECRET. The scheduled call finishes stock work (`booking_stock`)
 * that a sale or booking saved and could not do at once; `?jobs=1` advances every
 * resumable bg_jobs row. Both work within a budget. Also runs
 * the inbox evaluator (spec 2026-10-10-hub-inbox-notifications-reminders
 * Slice 2) — a per-org sweep, not a bg_jobs row, so it runs independently of
 * `runTick` and never lets one org's failure affect another's or the job
 * runtime's own result. Spec 041 S4 adds the door follow-up sweep the same way:
 * isolated, capped (25 sends, 40 s), independent of `?jobs=1`.
 * Wired on netcup: the crontab runs `health-gated-tick jobs` every 30 minutes
 * (`15-59/30`, src/lib/automations/system-automations.ts) against the loopback
 * hub worker; no Vercel cron calls it. NOTE: this path must also be in the
 * hooks.server.ts unauth allowlist.
 *
 * After a tick where nothing reported an error, it pings JOBS_TICK_HEARTBEAT_URL
 * (an external dead-man check, like the gateway's BACKUP_HEARTBEAT_URL), so a
 * tick that stops running or keeps failing can alert off-box.
 */
// NO per-route `export const config` here: it makes adapter-vercel split this
// route into its own function and every locale-prefixed URL (/en/*, /es/*)
// falls to an empty catch-all and 404s (prod incident 2026-07-16, repeated
// 2026-10-11 by this file). The global adapter `maxDuration: 300` already
// covers this tick (svelte.config.js).

export const GET: RequestHandler = async ({ request }) => {
  const secret = env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) throw error(401);
  // A caller without ?jobs=1, like the netcup crontab, advances stock jobs only. A
  // Vercel cron that advanced every type on 2026-10-11 revived months of dormant
  // brain-corpus jobs whose knowledge_documents writes saturated Postgres and timed
  // out every login. Add a type here only after checking its waiting rows.
  const res =
    new URL(request.url).searchParams.get('jobs') === '1'
      ? await runTick(50_000)
      : await runStockJobs();
  let inbox: Awaited<ReturnType<typeof evaluateInboxRules>> | { error: string };
  try {
    inbox = await evaluateInboxRules();
  } catch (err) {
    console.error('[jobs/tick] inbox evaluator failed', err);
    inbox = { error: err instanceof Error ? err.message : String(err) };
  }
  let followUps: Awaited<ReturnType<typeof runDoorFollowUps>> | { error: string };
  try {
    followUps = await runDoorFollowUps(new Date());
  } catch (err) {
    console.error('[jobs/tick] door follow-ups failed', err instanceof Error ? err.name : 'error');
    followUps = { error: 'door_follow_ups_failed' };
  }
  // Spec 118: sends left in progress by a dead invocation, every org, every tick.
  let staleSends: Awaited<ReturnType<typeof reapStaleSends>> | { error: string };
  try {
    staleSends = await reapStaleSends();
  } catch (err) {
    console.error('[jobs/tick] stale-send sweep failed', err instanceof Error ? err.name : 'error');
    staleSends = { error: 'stale_sends_failed' };
  }
  const bookingLifecycle = await runBookingLifecycleClock();
  const body = {
    ...res,
    inbox,
    followUps,
    staleSends,
    ...(bookingLifecycle.length ? { bookingLifecycle } : {}),
  };
  if (!hasError(body)) await pingHeartbeat();
  return json(body);
};

// A failure is an `error` in the answer, so the heartbeat stays silent for that run.
async function runStockJobs() {
  try {
    const { advanced, failed } = await runTick(50_000, ['booking_stock']);
    return { advanced, ...(failed ? { failed, error: 'stock_jobs_failed' } : {}) };
  } catch (err) {
    console.error('[jobs/tick] stock jobs failed', err instanceof Error ? err.name : 'error');
    return { advanced: 0, error: 'stock_jobs_failed' };
  }
}

// True when any result, at any depth, carries a non-null `error` (sweep or per-org).
function hasError(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasError);
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (record.error ?? null) !== null || Object.values(record).some(hasError);
}

// Unset = no ping. A failed ping is logged and never fails the tick.
async function pingHeartbeat(): Promise<void> {
  const url = env.JOBS_TICK_HEARTBEAT_URL;
  if (!url) return;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) console.error('[jobs/tick] heartbeat ping failed', res.status);
  } catch (err) {
    // The URL may embed the check's secret: log the error name only.
    console.error('[jobs/tick] heartbeat ping failed', err instanceof Error ? err.name : 'error');
  }
}
