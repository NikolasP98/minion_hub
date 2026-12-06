import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { listChatMessages } from '$server/services/chat.service';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOwnStoredChat, storedChatAccess } from '$server/auth/chat-access';

export const GET: RequestHandler = async ({ locals, url }) => {
  const ctx = await requireCoreCtx(locals);
  const agentId = url.searchParams.get('agentId');
  const limit = parseInt(url.searchParams.get('limit') ?? '200', 10);

  if (!agentId) return json({ messages: [] });
  const access = await storedChatAccess(locals, ctx.tenantId);
  if (!access.audit) requireOwnStoredChat(access, agentId);

  try {
    const messages = await listChatMessages(
      ctx,
      agentId,
      limit,
      access.audit ? undefined : access.own?.gatewayId,
    );
    return json({ messages });
  } catch {
    return json({ messages: [] });
  }
};
