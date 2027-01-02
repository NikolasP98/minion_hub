import { error, fail, redirect } from '@sveltejs/kit';
import { localizePath } from '$lib/canonical-path';
import { customPagesEnabled } from '$lib/custom-pages/availability';
import { pageTitle } from '$lib/custom-pages/document';
import { requireDataset } from '$server/auth/dataset-ctx';
import { previewSandboxConversion } from '$server/custom-pages/conversion';
import { createCustomPage, listCustomPages } from '$server/custom-pages/pages.service';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, setHeaders, url }) => {
  if (!customPagesEnabled()) error(404);
  const ctx = await requireDataset(locals, 'settings', 'manage');
  setHeaders({ 'cache-control': 'private, no-store' });
  if (url.searchParams.get('conversion') === 'preview') {
    return { pages: [], conversion: await previewSandboxConversion(locals, ctx) };
  }
  return { pages: await listCustomPages(ctx) };
};

export const actions = {
  default: async ({ request, locals }) => {
    if (!customPagesEnabled()) error(404);
    const ctx = await requireDataset(locals, 'settings', 'manage');
    if (new URL(request.url).searchParams.get('conversion') === 'preview') error(405);
    const title = pageTitle.safeParse((await request.formData()).get('title'));
    if (!title.success) return fail(400, { invalidTitle: true });
    const page = await createCustomPage(ctx, title.data);
    redirect(303, localizePath('/home/pages/' + page.id));
  },
} satisfies Actions;
