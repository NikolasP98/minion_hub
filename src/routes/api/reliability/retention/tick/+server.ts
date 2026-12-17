import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { runRetention } from '$server/services/retention.service';
import { pruneFinishedJobPayloads } from '$server/services/job-payload-retention';
import { getCoreDb } from '$server/db/pg-client';

/**
 * GET /api/reliability/retention/tick — telemetry retention for the hub-owned
 * Turso tables. Bearer $CRON_SECRET. **DRY-RUN by default** (reports what WOULD
 * be pruned); pass `?apply=1` to actually delete. Signal is never touched
 * (high/critical/medium severity, `agent.llm.usage`, `*.error`/`*.failure`).
 * This path must also be in the hooks.server.ts unauth allowlist. Wire on netcup
 * as a daily crontab line hitting this URL with the secret.
 *
 * Also blanks finished background-job payloads 30 days after the job ended (meta spec
 * 206, `job-payload-retention.ts`), at most 10 batches of 200 rows per tick.
 * TODO(handoff): this tick is still `wiring: 'unscheduled'` (system-automations.ts), so the
 * 30-day payload retention only runs when someone calls it; wiring it is an owner call
 * (meta proposals/2026-12-17-hub-db-slim-open-ends.md).
 */
export const GET: RequestHandler = async ({ request, url }) => {
  const secret = env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) throw error(401);
  const apply = url.searchParams.get('apply') === '1';
  const result = await runRetention({ apply });
  const jobPayloads = await pruneFinishedJobPayloads(getCoreDb(), { apply, maxBatches: 10 });
  return json({ ...result, jobPayloads });
};
