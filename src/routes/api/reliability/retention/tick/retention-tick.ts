import { json } from '@sveltejs/kit';
import { runRetention } from '$server/services/retention.service';
import { pruneFinishedJobPayloads } from '$server/services/job-payload-retention';
import { pruneChangeHistory } from '$server/services/change-history-retention';
import { getCoreDb } from '$server/db/pg-client';

const failure = (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) });

/**
 * Shared body of `/api/reliability/retention/tick` (dry run unless `?apply=1`) and
 * `/tick/apply` (the daily Vercel cron). Three independent prunes, in this order: finished
 * background-job payloads 30 days after the job ended (meta spec 206,
 * `job-payload-retention.ts`, at most 10 batches of 200 rows per tick), change-history rows older
 * than two years (Reglamento 29733 art. 46.3; meta spec 207, `change-history-retention.ts`, at most 10 batches of
 * 500 rows), then telemetry in the legacy Turso tables. One failing never skips another; any
 * failure answers 500 so it shows in the cron log.
 * Callers check the cron secret first.
 */
export async function retentionTick(apply: boolean): Promise<Response> {
  let failed = false;
  // Bounded payload prune first: the telemetry DELETE has no row cap, and if it outlived the
  // function limit it would otherwise starve the payload prune every day.
  const jobPayloads = await pruneFinishedJobPayloads(getCoreDb(), { apply, maxBatches: 10 }).catch(
    (e: unknown) => {
      failed = true;
      console.error('[retention] job payload prune failed', e);
      return failure(e);
    },
  );
  const changeHistory = await pruneChangeHistory(getCoreDb(), { apply, maxBatches: 10 }).catch(
    (e: unknown) => {
      failed = true;
      console.error('[retention] change history prune failed', e);
      return failure(e);
    },
  );
  const telemetry = await runRetention({ apply }).catch((e: unknown) => {
    failed = true;
    console.error('[retention] telemetry prune failed', e);
    return failure(e);
  });
  return json({ telemetry, jobPayloads, changeHistory }, { status: failed ? 500 : 200 });
}
