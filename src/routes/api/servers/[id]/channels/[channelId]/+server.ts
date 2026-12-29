import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import {
  getChannel,
  updateChannel,
  deleteChannel,
  isValidChannelStatus,
} from '$server/services/channel.service';
import { getServerCtx } from '$server/auth/core-ctx';
import { ensureGatewayWhatsappAccountSafe } from '$server/services/org-config-sync.service';
import { publishChannel, signalChannelChange } from '$server/services/channel-publish.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { assertChannelOn, PluginDisabledError } from '$server/services/plugin-org.service';
import { pluginDisabledResponse } from '$lib/server/plugin-route-access';

export const GET: RequestHandler = async ({ locals, params }) => {
  const ctx = await getServerCtx(locals, params.id!);
  if (!ctx) throw error(401);
  try {
    const channel = await getChannel(ctx, params.channelId!);
    if (!channel) throw error(404, 'Channel not found');
    await assertChannelOn(ctx, channel.type, ctx.gatewayId);
    const { enabled: _enabled, ...detail } = channel;
    return json({ channel: detail });
  } catch (e) {
    if (e instanceof PluginDisabledError) return pluginDisabledResponse();
    if (e && typeof e === 'object' && 'status' in e) throw e;
    console.error(`[GET /api/servers/${params.id}/channels/${params.channelId}]`, e);
    return json(
      { ok: false, error: e instanceof Error ? e.message : 'Unknown error' },
      { status: 500 },
    );
  }
};

export const PUT: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await getServerCtx(locals, params.id!);
  if (!ctx) throw error(401);
  await requireOrgCapability(locals, 'channels', 'edit');
  try {
    const existing = await getChannel(ctx, params.channelId!);
    if (!existing) throw error(404, 'Channel not found');

    const body = await request.json();

    const input: Record<string, unknown> = {};
    if (body.label !== undefined) input.label = body.label;
    if (typeof body.accountId === 'string' && body.accountId.trim()) {
      input.accountId = body.accountId.trim();
    }
    if (body.status !== undefined) {
      if (!isValidChannelStatus(body.status)) throw error(400, `Invalid status: ${body.status}`);
      input.status = body.status;
    }
    if (typeof body.enabled === 'boolean') input.enabled = body.enabled;
    // Behavior controls stored on the Hub row.
    if (body.replies !== undefined) {
      if (body.replies !== 'none' && body.replies !== 'bound') {
        throw error(400, `Invalid replies: ${body.replies} (expected 'none' | 'bound')`);
      }
      input.replies = body.replies;
    }
    if (body.allowFrom !== undefined) {
      if (
        !Array.isArray(body.allowFrom) ||
        body.allowFrom.some((x: unknown) => typeof x !== 'string')
      ) {
        throw error(400, 'allowFrom must be a string[]');
      }
      input.allowFrom = body.allowFrom;
    }
    if (body.groupAllowFrom !== undefined) {
      if (
        !Array.isArray(body.groupAllowFrom) ||
        body.groupAllowFrom.some((x: unknown) => typeof x !== 'string')
      ) {
        throw error(400, 'groupAllowFrom must be a string[]');
      }
      input.groupAllowFrom = body.groupAllowFrom;
    }
    if (typeof body.requireMention === 'boolean') input.requireMention = body.requireMention;
    if (body.settings?.memberAgents !== undefined) {
      if (typeof body.settings.memberAgents !== 'boolean' || existing.type !== 'whatsapp') {
        throw error(400, 'settings.memberAgents must be a boolean on a WhatsApp channel');
      }
      input.memberAgents = body.settings.memberAgents;
    }
    if (body.credentials !== undefined) input.credentials = body.credentials;
    if (body.credentialsMeta !== undefined) input.credentialsMeta = body.credentialsMeta;

    for (const key of ['enabled', 'status', 'accountId'] as const) {
      if (input[key] === existing[key]) delete input[key];
    }
    const pairingAccount =
      existing.type === 'whatsapp' && typeof input.accountId === 'string'
        ? input.accountId
        : undefined;
    if (
      input.enabled === true ||
      input.status === 'active' ||
      input.status === 'pairing' ||
      pairingAccount
    ) {
      await assertChannelOn(ctx, existing.type, ctx.gatewayId);
    }

    await updateChannel(ctx, params.channelId!, input);

    // On pair-persist (account_id bound to a phone), additively register the account
    // in gateway.json so a non-wizard channel survives the next gateway restart.
    // whatsapp only (token-less QR); no-op when the account is already configured.
    if (pairingAccount) {
      const label = typeof input.label === 'string' ? input.label : existing.label;
      await ensureGatewayWhatsappAccountSafe(ctx.gatewayId, pairingAccount, label);
    }

    // Signal a mirror refresh for account-keyed channels and warm the WhatsApp projection.
    // A matching mirror entry affects WhatsApp access only in CHANNEL_CONFIG_SOURCE=db mode.
    // TODO(handoff): Qualify the gateway source before resuming WhatsApp reminders. JSON mode
    // ignores these values. See proposals/2026-12-06-qualify-whatsapp-reply-config-source.md.
    void publishChannel(ctx, params.channelId!);

    return json({ ok: true });
  } catch (e) {
    if (e instanceof PluginDisabledError) return pluginDisabledResponse();
    if (e && typeof e === 'object' && 'status' in e) throw e;
    console.error(`[PUT /api/servers/${params.id}/channels/${params.channelId}]`, e);
    return json(
      { ok: false, error: e instanceof Error ? e.message : 'Unknown error' },
      { status: 500 },
    );
  }
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  const ctx = await getServerCtx(locals, params.id!);
  if (!ctx) throw error(401);
  await requireOrgCapability(locals, 'channels', 'delete');
  try {
    // Capture type+accountId before the row is gone, so we can fire the change signal
    // afterward (publishChannel can't — it reads the now-deleted row).
    const existing = await getChannel(ctx, params.channelId!);
    await deleteChannel(ctx, params.channelId!);
    // Signal the gateway to re-hydrate its mirror immediately (drop the deleted account
    // + restart that channel type under CHANNEL_RUNTIME_APPLY) instead of waiting for
    // the 5-min re-hydration tick. Fire-and-forget; self-gates to migrated types.
    if (existing?.accountId) void signalChannelChange(existing.type, existing.accountId);
    return json({ ok: true });
  } catch (e) {
    console.error(`[DELETE /api/servers/${params.id}/channels/${params.channelId}]`, e);
    return json(
      { ok: false, error: e instanceof Error ? e.message : 'Unknown error' },
      { status: 500 },
    );
  }
};
