import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { listSessions, upsertSession } from '$server/services/session.service';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { resolveGatewayId } from '$server/services/gateway.pg.service';
import { whatsAppOffOnGateway } from '$server/services/whatsapp-switch.service';
import { deriveOrigin } from '$lib/utils/event-origin';

export const GET: RequestHandler = async ({ locals, params }) => {
  const ctx = await requireCoreCtx(locals);

  const sessions = await listSessions(ctx, params.id!);
  if (!sessions.some(({ sessionKey }) => deriveOrigin(sessionKey).channel === 'whatsapp'))
    return json({ sessions });
  const gatewayId = await resolveGatewayId(params.id!);
  if (!gatewayId || !(await whatsAppOffOnGateway({ ...ctx, gatewayId }))) return json({ sessions });
  return json({
    sessions: sessions.filter(({ sessionKey }) => deriveOrigin(sessionKey).channel !== 'whatsapp'),
  });
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await requireCoreCtx(locals);

  const body = await request.json();
  const id = await upsertSession(ctx, { ...body, serverId: params.id! });
  return json({ ok: true, id });
};
