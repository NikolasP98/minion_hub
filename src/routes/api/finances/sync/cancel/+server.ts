import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { requireFinanceProvider } from '$server/services/finance-availability';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { requireAdmin } from '$server/auth/authorize';
import { parseBody } from '$server/api/validate';
import { requestCancel } from '$server/services/finance-sync-jobs.service';

const postSchema = z.object({ provider: z.enum(['susii', 'sunat-sire']) });

/** POST /api/finances/sync/cancel { provider } — request a hard cancel (admin). */
export const POST: RequestHandler = async ({ locals, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const body = await parseBody(request, postSchema);
  const { provider } = body;
  await requireFinanceProvider(ctx, provider);
  if (provider === 'susii') await requireOrgCapability(locals, 'finance', 'edit');
  else requireAdmin(locals);
  await requestCancel(ctx, provider);
  return json({ ok: true });
};
