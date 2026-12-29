import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { resolveOrgGatewayRpc } from '$lib/server/gateway-rpc';
import { parseBody } from '$server/api/validate';
import { getServerCtx } from '$server/auth/core-ctx';
import { rejectSimulatedDelegation } from '$server/auth/effective-authority';
import { checkRateLimit } from '$server/auth/rate-limit';
import { requireOrgCapability } from '$server/services/rbac.service';
import { assertChannelOn, PluginDisabledError } from '$server/services/plugin-org.service';
import { pluginDisabledResponse } from '$lib/server/plugin-route-access';
import {
  finalizeDevCopyRemoval,
  isDevCopyRecipient,
  isDevCopySlot,
  issueDevCopySend,
  listDevCopies,
} from '$server/services/whatsapp-dev-copy.service';

const slot = z.string().refine(isDevCopySlot);
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('remove'), accountId: slot }),
  z.object({
    action: z.literal('send'),
    accountId: slot,
    to: z.string().trim().refine(isDevCopyRecipient),
    text: z.string().trim().min(1).max(2000),
  }),
]);

async function requireDevManager(locals: App.Locals, serverId: string) {
  rejectSimulatedDelegation();
  // Actual signed-in person, not a gateway bearer, API key or AUTH_DISABLED.
  if (!locals.authSessionId || !locals.user?.supabaseId || locals.serverId) throw error(401);
  if (locals.buildChannel !== 'dev') throw error(403, 'Select the Dev gateway');
  await requireOrgCapability(locals, 'channels', 'manage');
  const ctx = await getServerCtx(locals, serverId);
  if (!ctx) throw error(404);
  return ctx;
}

export const GET: RequestHandler = async ({ locals, params }) => {
  const ctx = await requireDevManager(locals, params.id);
  try {
    await assertChannelOn(ctx, 'whatsapp', ctx.gatewayId);
  } catch (cause) {
    if (cause instanceof PluginDisabledError) return pluginDisabledResponse();
    throw cause;
  }
  return json({ copies: await listDevCopies(ctx.db, ctx.gatewayId, ctx.tenantId) });
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await requireDevManager(locals, params.id);
  const body = await parseBody(request, input);
  const gateway = await resolveOrgGatewayRpc(ctx.tenantId, 'dev');
  if (gateway.gatewayId !== ctx.gatewayId) throw error(404);
  if (body.action === 'send') {
    try {
      await assertChannelOn(ctx, 'whatsapp', ctx.gatewayId);
    } catch (cause) {
      if (cause instanceof PluginDisabledError) return pluginDisabledResponse();
      throw cause;
    }
  }
  if (!checkRateLimit(`wa-dev-manual:${ctx.profileId}`, 10, 60_000)) throw error(429);

  if (body.action === 'remove') {
    const copies = await listDevCopies(ctx.db, ctx.gatewayId, ctx.tenantId);
    if (!copies.some((copy) => copy.accountId === body.accountId)) throw error(404);
    const result = await gateway.call<{
      cleared?: boolean;
      devCopy?: boolean;
      remoteUnlinked?: boolean;
    }>(
      'channels.logout',
      { channel: 'whatsapp', accountId: body.accountId },
      { timeoutMs: 35_000 },
    );
    if (result?.devCopy !== true || result.cleared !== true)
      throw error(502, 'Removal not confirmed');
    await finalizeDevCopyRemoval(ctx.db, ctx.gatewayId, ctx.tenantId, body.accountId);
    return json({ ok: true, remoteUnlinked: result.remoteUnlinked === true });
  }

  const { accountId, to, text } = body;
  const permitId = await issueDevCopySend(ctx.db, ctx.gatewayId, ctx.tenantId, {
    accountId,
    to,
    text,
  });
  if (!permitId) throw error(404, 'No matching Dev copy for this recipient');
  // No automatic retry after dispatch. The permit is single-use and only the
  // selected gateway can consume it. This path never writes to the Hub ledger.
  await gateway.call('whatsapp.devCopy.send', { permitId, accountId, to, text });
  return json({ ok: true });
};
