import { json, error } from '@sveltejs/kit';
import { customPagesEnabled } from '$lib/custom-pages/availability';
import { requireDataset } from '$server/auth/dataset-ctx';
import { pageCommand, pageId } from '$lib/custom-pages/document';
import { dispatchPageCommand, PageCommandError } from '$server/custom-pages/commands';
import { readPageCommand } from '$server/custom-pages/read-command';
import type { RequestHandler } from './$types';

const noCache = { 'cache-control': 'private, no-store' };

export const POST: RequestHandler = async ({ params, locals, request }) => {
  if (!customPagesEnabled()) error(404);
  const ctx = await requireDataset(locals, 'settings', 'manage');
  const id = pageId.safeParse(params.id);
  if (!id.success) error(404);
  try {
    const parsed = pageCommand.safeParse(await readPageCommand(request));
    if (!parsed.success)
      throw new PageCommandError('invalid_command', 400, parsed.error.issues[0]?.path.join('.'));
    const result = await dispatchPageCommand(locals, ctx, id.data, parsed.data, request.signal);
    return json(result, { headers: noCache });
  } catch (cause) {
    if (cause instanceof PageCommandError) {
      return json(
        { error: cause.code, field: cause.field },
        { status: cause.status, headers: noCache },
      );
    }
    if (request.signal.aborted) return new Response(null, { status: 499, headers: noCache });
    throw cause;
  }
};
