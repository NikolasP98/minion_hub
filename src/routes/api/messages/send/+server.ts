import { GatewayTargetChangedError } from '$lib/dev-gateway-selection';
import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { sendConversationMessage, sendFromPage } from '$server/services/crm-send.service';

const postSchema = z.object({
  channel: z.string().min(1).max(200),
  chatId: z.string().min(1).max(500),
  text: z.string().min(1).max(20_000),
  clientId: z.string().max(200).optional(),
  orgId: z.string().max(200).optional(),
  gatewayId: z.string().max(200).optional(),
});

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Spec 168 contract 2: the WhatsApp page's body, selected by the presence of `accountId`. */
const pageSchema = z
  .object({
    channel: z.literal('whatsapp'),
    accountId: z.string().min(1).max(200),
    chatId: z.string().min(1).max(500).optional(),
    to: z.string().min(1).max(40).optional(),
    text: z.string().min(1).max(20_000),
    clientId: z.string().regex(UUID_V4),
    buildChannel: z.enum(['dev', 'prd']),
    gatewayId: z.string().min(1).max(200),
  })
  .strict()
  .refine((b) => (b.chatId === undefined) !== (b.to === undefined));

/**
 * POST /api/messages/send — reply into an existing conversation (omnichat dock).
 * Write-gated centrally via API_WRITE_PREFIXES ('/api/messages' → crm).
 */
export const POST: RequestHandler = async ({ locals, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const peek = (await request
    .clone()
    .json()
    .catch(() => null)) as Record<string, unknown> | null;
  if (peek && typeof peek === 'object' && ('accountId' in peek || 'to' in peek)) {
    const page = pageSchema.safeParse(peek);
    if (!page.success) return json({ code: 'invalid_request' }, { status: 400 });
    const { status, body } = await sendFromPage(ctx, page.data);
    return json(body, { status });
  }
  const body = await parseBody(request, postSchema);
  try {
    return json(
      await sendConversationMessage(ctx, {
        channel: body.channel.trim(),
        chatId: body.chatId.trim(),
        text: body.text,
        clientId: body.clientId?.trim() || undefined,
        target: { orgId: body.orgId, gatewayId: body.gatewayId },
      }),
    );
  } catch (e) {
    if (e instanceof GatewayTargetChangedError) {
      return json({ code: 'gateway_changed', message: e.message }, { status: 409 });
    }
    throw error(502, e instanceof Error ? e.message : 'Send failed');
  }
};
