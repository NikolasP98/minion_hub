import { isHttpError, json } from '@sveltejs/kit';
import { pageCommand } from '$lib/custom-pages/document';
import { dispatchPageCommand, PageCommandError } from '$server/custom-pages/commands';
import { readPageCommand } from '$server/custom-pages/read-command';
import { requireQaLoansPage } from '$server/custom-pages/qa-loans.service';
import { requireDevBackend } from '$server/dev-backend';
import type { RequestHandler } from './$types';

const headers = { 'cache-control': 'private, no-store' };

export const POST: RequestHandler = async ({ locals, url, params, request }) => {
  try {
    requireDevBackend(locals);
    const { ctx, canReadFinance } = await requireQaLoansPage(locals, url, params.id);
    const parsed = pageCommand.safeParse(await readPageCommand(request));
    if (!parsed.success || parsed.data.kind !== 'load')
      throw new PageCommandError('invalid_command', 400);
    if (!canReadFinance) throw new PageCommandError('dataset_forbidden', 403);
    const result = await dispatchPageCommand(locals, ctx, params.id, parsed.data, request.signal);
    const final = await requireQaLoansPage(locals, url, params.id);
    if (final.page.revision !== parsed.data.revision)
      throw new PageCommandError('revision_conflict', 409);
    if (!final.canReadFinance) throw new PageCommandError('dataset_forbidden', 403);
    return json(result, { headers });
  } catch (cause) {
    if (isHttpError(cause, 404)) return json({ error: 'not_found' }, { status: 404, headers });
    if (cause instanceof PageCommandError)
      return json({ error: cause.code }, { status: cause.status, headers });
    if (request.signal.aborted) return new Response(null, { status: 499, headers });
    throw cause;
  }
};
