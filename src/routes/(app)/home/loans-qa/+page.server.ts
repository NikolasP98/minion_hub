import { error, redirect } from '@sveltejs/kit';
import { localizePath } from '$lib/canonical-path';
import { requireDataset } from '$server/auth/dataset-ctx';
import { QA_LOANS_PATH } from '$server/custom-pages/qa-loans-release';
import {
  qaLoansAvailable,
  readQaLoansOffer,
  setQaLoansVisibility,
} from '$server/custom-pages/qa-loans.service';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

async function managementContext({ locals, url }: RequestEvent) {
  if (!qaLoansAvailable(locals, url) || !locals.user?.supabaseId) error(404, 'Not found');
  return requireDataset(locals, 'settings', 'manage');
}

export const load: PageServerLoad = async (event) => {
  const ctx = await managementContext(event);
  event.setHeaders({ 'cache-control': 'private, no-store' });
  return { org: ctx.tenantId, ...(await readQaLoansOffer(ctx)) };
};

function changeVisibility(operation: 'apply' | 'remove' | 'restore') {
  return async (event: RequestEvent) => {
    const ctx = await managementContext(event);
    const form = await event.request.formData();
    if (form.get('org') !== ctx.tenantId) error(409, 'The active organization changed.');
    await setQaLoansVisibility(ctx, operation, form.get('digest'), form.get('version'));
    redirect(303, localizePath(QA_LOANS_PATH));
  };
}

export const actions = {
  apply: changeVisibility('apply'),
  remove: changeVisibility('remove'),
  restore: changeVisibility('restore'),
} satisfies Actions;
