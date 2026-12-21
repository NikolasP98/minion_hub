import { error } from '@sveltejs/kit';
import { requireDataset } from '$server/auth/dataset-ctx';
import { listAssignedDrafts } from '$server/services/clinic-drafts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, setHeaders }) => {
  // TODO(handoff): Wire revisioned clinical continuation after cutover (Hub #1627).
  const drafts = await listAssignedDrafts(await requireDataset(locals, 'crm'));
  if (!drafts.length) throw error(404, 'Not found');
  setHeaders({ 'cache-control': 'private, no-store' });
  return { drafts };
};
