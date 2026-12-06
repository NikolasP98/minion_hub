import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { getGroupchatRun } from '$server/services/groupchat.service';
import { requireStoredChatMembership } from '$server/auth/chat-access';
import { requireFeature } from '$server/services/entitlements.service';

// Poll a run: status + agents + full transcript.
export const GET: RequestHandler = async ({ locals, params }) => {
  await requireFeature(locals, 'ai');
  if (!locals.tenantCtx) throw error(401);
  const tenantId = locals.tenantCtx.tenantId;
  const access = await requireStoredChatMembership(locals, tenantId);
  const ctx = await getGroupchatRun(tenantId, params.id!, (creator) => {
    if (!access.audit && creator !== access.user.id) {
      throw error(403, "This role cannot open another person's group chat");
    }
  });
  if (!ctx) throw error(404);
  return json(ctx);
};
