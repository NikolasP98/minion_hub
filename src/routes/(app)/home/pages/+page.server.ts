import { error, fail, redirect } from '@sveltejs/kit';
import { localizePath } from '$lib/canonical-path';
import { customPagesEnabled } from '$lib/custom-pages/availability';
import { pageTitle } from '$lib/custom-pages/document';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { createCustomPage, listCustomPages } from '$server/custom-pages/pages.service';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, setHeaders }) => {
  if (!customPagesEnabled()) error(404);
  await requireOrgCapability(locals, 'settings', 'manage');
  setHeaders({ 'cache-control': 'private, no-store' });
  return { pages: await listCustomPages(await requireCoreCtx(locals)) };
};

export const actions = {
  default: async ({ request, locals }) => {
    if (!customPagesEnabled()) error(404);
    await requireOrgCapability(locals, 'settings', 'manage');
    const ctx = await requireCoreCtx(locals);
    const title = pageTitle.safeParse((await request.formData()).get('title'));
    if (!title.success) return fail(400, { invalidTitle: true });
    const page = await createCustomPage(ctx, title.data);
    redirect(303, localizePath('/home/pages/' + page.id));
  },
} satisfies Actions;
