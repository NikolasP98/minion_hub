import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { requireFinanceProvider } from '$server/services/finance-availability';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { getActiveJob, getLatestJob, getJobById } from '$server/services/finance-sync-jobs.service';

/** GET /api/finances/sync/status?provider= — current/last job for the UI poller. */
export const GET: RequestHandler = async ({ locals, url }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const provider = url.searchParams.get('provider');
  const jobId = url.searchParams.get('jobId');
  if (jobId !== null && !z.string().uuid().safeParse(jobId).success)
    throw error(400, 'Invalid job ID');
  if (provider !== null && provider !== 'susii' && provider !== 'sunat-sire')
    throw error(400, 'Unsupported finance source provider.');
  if (!jobId && provider === null) throw error(400, 'Provide a finance source provider.');
  if (provider === 'susii') {
    await requireFinanceProvider(ctx, provider);
    await requireOrgCapability(locals, 'finance', 'view');
  }

  const candidate =
    provider && !jobId
      ? ((await getActiveJob(ctx, provider)) ?? (await getLatestJob(ctx, provider)))
      : await getJobById(ctx, jobId!);
  // The job ID alone carries no proof of provider or authorization.
  if (candidate?.provider === 'susii' && provider !== 'susii') {
    await requireFinanceProvider(ctx, candidate.provider);
    await requireOrgCapability(locals, 'finance', 'view');
  }
  const job = provider && candidate?.provider && candidate.provider !== provider ? null : candidate;
  return json({
    jobId: job?.id ?? null,
    active: job ? job.status === 'queued' || job.status === 'running' : false,
    status: job?.status ?? null,
    total: job?.total ?? null,
    processed: job?.processed ?? 0,
    error: job?.error ?? null,
    startedAt: job?.startedAt ?? null,
    finishedAt: job?.finishedAt ?? null,
  });
};
