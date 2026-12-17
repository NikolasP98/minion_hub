import type { RequestHandler } from '@sveltejs/kit';
import { requireCronSecret } from '$server/auth/authorize';
import { retentionTick } from './retention-tick';

/**
 * GET /api/reliability/retention/tick — telemetry retention for the hub-owned Turso
 * tables plus the 30-day job payload retention (see `retention-tick.ts`). Bearer
 * $CRON_SECRET. **DRY-RUN by default** (reports what WOULD be pruned); pass `?apply=1` to
 * actually prune. Signal is never touched (high/critical/medium severity,
 * `agent.llm.usage`, `*.error`/`*.failure`). The daily schedule calls `/tick/apply`.
 */
export const GET: RequestHandler = async ({ request, url }) => {
  requireCronSecret(request);
  return retentionTick(url.searchParams.get('apply') === '1');
};
