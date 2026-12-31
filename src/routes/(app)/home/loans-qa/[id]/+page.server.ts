import { requireQaLoansPage } from '$server/custom-pages/qa-loans.service';
import type { PageServerLoad } from './$types';

export const ssr = true;

export const load: PageServerLoad = async ({ locals, params, url, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' });
  const { ctx, page } = await requireQaLoansPage(locals, url, params.id);
  return { page, instanceKey: [ctx.tenantId, ctx.profileId, page.id, page.revision].join(':') };
};
