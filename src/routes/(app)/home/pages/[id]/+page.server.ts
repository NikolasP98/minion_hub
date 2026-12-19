import { error } from '@sveltejs/kit';
import { customPagesEnabled } from '$lib/custom-pages/availability';
import { pageId } from '$lib/custom-pages/document';
import { requireDataset } from '$server/auth/dataset-ctx';
import { loadCustomPage } from '$server/custom-pages/pages.service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, locals, setHeaders }) => {
  if (!customPagesEnabled()) error(404);
  const ctx = await requireDataset(locals, 'settings', 'manage');
  const parsed = pageId.safeParse(params.id);
  if (!parsed.success) error(404);
  const page = await loadCustomPage(ctx, parsed.data);
  if (!page) error(404);
  setHeaders({ 'cache-control': 'private, no-store' });
  return { page, instanceKey: ctx.tenantId + ':' + (ctx.profileId ?? '') + ':' + page.id };
};
