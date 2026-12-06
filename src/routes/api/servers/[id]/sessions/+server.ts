import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { listSessions, upsertSession } from '$server/services/session.service';
import { requireCoreCtx } from '$server/auth/core-ctx';
import {
  chatKeyAgent,
  denyStoredChat,
  requireOwnStoredChat,
  storedChatAccess,
} from '$server/auth/chat-access';

export const GET: RequestHandler = async ({ locals, params }) => {
  const ctx = await requireCoreCtx(locals);
  const access = await storedChatAccess(locals, ctx.tenantId, params.id!);
  if (!access.audit && !access.own) return json({ sessions: [] });
  const sessions = await listSessions(
    ctx,
    params.id!,
    access.audit ? undefined : access.own?.agentId,
  );
  return json({ sessions });
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await requireCoreCtx(locals);
  const access = await storedChatAccess(locals, ctx.tenantId, params.id!);
  const body = await request.json();
  if (!access.platform) {
    if (typeof body.sessionKey !== 'string' || typeof body.agentId !== 'string') denyStoredChat();
    requireOwnStoredChat(access, chatKeyAgent(body.sessionKey));
    requireOwnStoredChat(access, body.agentId);
    // The service generates the row identity and never trusts a browser-provided ID.
    delete body.id;
  }
  const id = await upsertSession(ctx, { ...body, serverId: params.id! });
  return json({ ok: true, id });
};
