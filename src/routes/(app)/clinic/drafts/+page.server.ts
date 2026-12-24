import { error, fail, redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { fromSameOrigin } from '$server/auth/csrf';
import { requireDataset } from '$server/auth/dataset-ctx';
import { listAssignedDrafts, resumeAssignedDraft } from '$server/services/clinic-drafts';
import { ownerFilter } from '$server/services/rbac.service';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, request, setHeaders }) => {
  if (request.method === 'GET') setHeaders({ 'cache-control': 'private, no-store' });
  const drafts = await listAssignedDrafts(
    await requireDataset(locals, 'crm'),
    await ownerFilter(locals, 'crm'),
  );
  if (!drafts.length) throw error(404, 'Not found');
  return { drafts };
};

const selection = z.object({
  draftRef: z.string().min(1).max(160),
  snapshotAt: z.iso.datetime({ offset: true }),
});
export const actions = {
  resume: async ({ locals, request, url, setHeaders }) => {
    if (!fromSameOrigin(request, url)) throw error(403, 'Same origin required');
    setHeaders({ 'cache-control': 'private, no-store' });
    const selected = selection.safeParse(Object.fromEntries(await request.formData()));
    if (!selected.success) return fail(400, { invalid: true });
    const ctx = await requireDataset(locals, 'crm');
    const id = await resumeAssignedDraft(
      ctx,
      selected.data.draftRef,
      selected.data.snapshotAt,
      await ownerFilter(locals, 'crm'),
    ).catch(() => {
      throw error(500, 'Clinic workflow unavailable');
    });
    if (!id) throw error(404, 'Not found');
    redirect(303, `/clinic/workflows?case=${id}`);
  },
} satisfies Actions;
