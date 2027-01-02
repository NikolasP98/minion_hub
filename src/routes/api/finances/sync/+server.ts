import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { requireFinanceProvider } from '$server/services/finance-availability';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { isModuleEnabled } from '$server/services/modules.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { getSource, sourceHasCredentials } from '$server/services/finance.service';
import { enqueueJob } from '$server/services/finance-sync-jobs.service';
import { advanceJob } from '$server/services/finance-sync.service';

const postSchema = z.object({ provider: z.enum(['susii', 'sunat-sire']) });

/** POST /api/finances/sync { provider } — enqueue a background sync and kick it. */
export const POST: RequestHandler = async ({ locals, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'finances'))) throw error(403, 'finances module disabled');
  const body = await parseBody(request, postSchema);
  const { provider } = body;
  await requireFinanceProvider(ctx, provider);
  if (provider === 'susii') {
    await requireOrgCapability(locals, 'finance', 'edit');
    const source = await getSource(ctx, provider);
    if (!source?.enabled || !sourceHasCredentials(source))
      throw error(409, 'Save the Susii connection before importing.');
  }
  const job = await enqueueJob(ctx, provider);
  // Detached: runs to completion on a persistent runtime (localhost / adapter-node);
  // on Vercel serverless it may be frozen after the response — the cron tick resumes it.
  void advanceJob(ctx, job.id, { budgetMs: Number.POSITIVE_INFINITY }).catch((cause: unknown) => {
    if (provider === 'susii')
      console.error('[finance-sync] Susii worker failed', { jobId: job.id });
    else console.error('[finance-sync] advanceJob failed', cause);
  });
  return json({ jobId: job.id, status: job.status });
};
