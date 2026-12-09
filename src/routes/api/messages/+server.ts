import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { error } from '@sveltejs/kit';
import { requireTenantCtx } from '$server/auth/authorize';
import {
  listMessages,
  listRecentConversations,
  listThreadMessages,
} from '$server/services/messages.service';

export const GET: RequestHandler = async ({ locals, request, url }) => {
  // TODO(handoff): apply inbox read permission and projection together with
  // the topic change in meta: proposals/2026-12-08-whatsapp-persistent-hub-inbox.md.
  const ctx = requireTenantCtx(locals);
  const num = (k: string) =>
    url.searchParams.get(k) ? Number(url.searchParams.get(k)) : undefined;
  const view = url.searchParams.get('view');
  // A commit notification can arrive before the tag invalidation. Honor an
  // explicit revalidation request without changing the tenant or read access.
  const fresh =
    request.headers
      .get('cache-control')
      ?.split(',')
      .some((directive) => directive.trim().toLowerCase() === 'no-cache') ?? false;

  // Omnichat dock: latest thread per (channel, chat_id) across all channels.
  if (view === 'conversations') {
    const conversations = await listRecentConversations(
      ctx.tenantId,
      num('limit') ?? 25,
      num('offset') ?? 0,
      { fresh },
    );
    return json({ conversations });
  }

  // Omnichat dock: one conversation's messages, cached.
  if (view === 'thread') {
    const channel = url.searchParams.get('channel');
    const chatId = url.searchParams.get('chatId');
    if (!channel || !chatId) throw error(400, 'channel and chatId are required');
    const rows = await listThreadMessages(ctx.tenantId, channel, chatId, num('limit') ?? 60, {
      fresh,
    });
    return json({ messages: rows });
  }

  const rows = await listMessages(ctx.tenantId, {
    channel: url.searchParams.get('channel') ?? undefined,
    chatId: url.searchParams.get('chatId') ?? undefined,
    accountId: url.searchParams.get('accountId') ?? undefined,
    agentId: url.searchParams.get('agentId') ?? undefined,
    since: num('since'),
    until: num('until'),
    limit: num('limit'),
    offset: num('offset'),
  });

  return json({ messages: rows });
};
