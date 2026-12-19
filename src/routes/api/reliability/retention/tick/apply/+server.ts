import type { RequestHandler } from '@sveltejs/kit';
import { requireCronSecret } from '$server/auth/authorize';
import { retentionTick } from '../retention-tick';

/**
 * GET /api/reliability/retention/tick/apply — the same tick with apply on. Vercel cron,
 * DAILY at 09:00 UTC = 04:00 Lima (`vercel.json`), outside the 01:00–02:30 Lima
 * maintenance window. Its own path because a Vercel cron `path` is not documented to
 * carry a query string. Bearer $CRON_SECRET.
 */
export const GET: RequestHandler = async ({ request }) => {
  requireCronSecret(request);
  return retentionTick(true);
};
