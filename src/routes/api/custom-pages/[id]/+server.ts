import { json, error } from '@sveltejs/kit';
import { customPagesEnabled } from '$lib/custom-pages/availability';
import { requireOrgCapability } from '$server/services/rbac.service';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { pageCommand, pageId } from '$lib/custom-pages/document';
import { dispatchPageCommand, PageCommandError } from '$server/custom-pages/commands';
import type { RequestHandler } from './$types';

const MAX_COMMAND_BYTES = 65_536;

async function readCommand(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim() !== 'application/json')
    throw new PageCommandError('expected_json', 415);
  if (!request.body) throw new PageCommandError('invalid_command', 400);
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_COMMAND_BYTES);
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.length > MAX_COMMAND_BYTES) {
        void reader.cancel().catch(() => {});
        throw new PageCommandError('command_too_large', 413);
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)));
  } catch (cause) {
    if (cause instanceof PageCommandError) throw cause;
    throw new PageCommandError('invalid_command', 400);
  } finally {
    reader.releaseLock();
  }
}

const noCache = { 'cache-control': 'private, no-store' };

export const POST: RequestHandler = async ({ params, locals, request }) => {
  if (!customPagesEnabled()) error(404);
  await requireOrgCapability(locals, 'settings', 'manage');
  const ctx = await requireCoreCtx(locals);
  const id = pageId.safeParse(params.id);
  if (!id.success) error(404);
  try {
    const parsed = pageCommand.safeParse(await readCommand(request));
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
