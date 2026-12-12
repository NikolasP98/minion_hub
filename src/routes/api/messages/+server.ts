import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { error } from '@sveltejs/kit';
import { requireTenantCtx } from '$server/auth/authorize';
import { requireOrgCapability } from '$server/services/rbac.service';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { readInstagramProjection } from '$server/services/meta/instagram-request';
import {
  listMessages,
  listRecentConversations,
  listScopedWhatsAppConversations,
  listScopedWhatsAppThread,
  listThreadMessages,
} from '$server/services/messages.service';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { usableWhatsAppAccounts } from '$server/services/crm-channels.service';
import { resolveWhatsAppPageTarget } from '$server/services/whatsapp-page.service';
import { currentBuildChannel } from '$server/gateway-channel';

/** A positive integer query param capped at `max`; absent or invalid → `fallback`. */
function cappedInt(url: URL, key: string, fallback: number, max: number): number {
  const n = Number(url.searchParams.get(key));
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

/**
 * Spec 168 contract 1: the WhatsApp page's reads, scoped to the gateway of the build
 * channel and to the accounts this person may use there.
 */
async function whatsappPageRead(
  locals: App.Locals,
  url: URL,
  view: string | null,
  fresh: boolean,
  init: ResponseInit,
): Promise<Response> {
  if (view !== 'accounts' && view !== 'conversations' && view !== 'thread')
    return json({ code: 'invalid_request' }, { ...init, status: 400 });
  if (view === 'accounts' && url.searchParams.get('channel') !== 'whatsapp')
    return json({ code: 'invalid_request' }, { ...init, status: 400 });
  // The page names the build channel it rendered with; the cookie behind
  // currentBuildChannel() is browser-wide, so another tab may have flipped it (review m4).
  const buildChannel = url.searchParams.get('buildChannel');
  if (buildChannel !== 'dev' && buildChannel !== 'prd')
    return json({ code: 'invalid_request' }, { ...init, status: 400 });
  if (buildChannel !== currentBuildChannel())
    return json({ code: 'gateway_changed' }, { ...init, status: 409 });
  const ctx = await requireCoreCtx(locals);
  const target = await resolveWhatsAppPageTarget(ctx);
  if (target.status === 'plugin_disabled')
    return json({ code: 'plugin_disabled' }, { ...init, status: 404 });
  if (target.status === 'no_gateway') {
    if (view === 'accounts') return json({ gateway: null, catalog: 'ok', accounts: [] }, init);
    if (view === 'conversations')
      return json({ gateway: null, catalog: 'ok', conversations: [] }, init);
    return json({ messages: [] }, init);
  }
  const { gateway, rpc } = target;
  // Never `fresh`: the account set is cached 30 s, so live refreshes and send polls do not
  // reach the gateway's channels.status (review M1).
  const set = await usableWhatsAppAccounts(ctx, rpc);
  if (view === 'accounts')
    return json({ gateway, catalog: set.catalog, accounts: set.accounts }, init);

  const usable = set.accounts.map((a) => a.accountId);
  const accountId = url.searchParams.get('accountId');
  if (accountId !== null && !usable.includes(accountId))
    return json({ code: 'account_not_usable' }, { ...init, status: 403 });
  const scope = { gatewayId: rpc.gatewayId, serverId: rpc.serverId, accounts: usable };

  if (view === 'conversations') {
    const conversations = await listScopedWhatsAppConversations(
      ctx.tenantId,
      accountId === null ? scope : { ...scope, accounts: [accountId] },
      cappedInt(url, 'limit', 25, 100),
      Math.max(0, Math.trunc(Number(url.searchParams.get('offset'))) || 0),
      { fresh },
    );
    return json({ gateway, catalog: set.catalog, conversations }, init);
  }

  const chatId = url.searchParams.get('chatId');
  if (accountId === null || !chatId)
    return json({ code: 'invalid_request' }, { ...init, status: 400 });
  const messages = await listScopedWhatsAppThread(
    ctx.tenantId,
    { ...scope, accounts: [accountId] },
    accountId,
    chatId,
    cappedInt(url, 'limit', 60, 200),
    { fresh },
  );
  return json({ messages }, init);
}

export const GET: RequestHandler = async ({ locals, request, url, platform }) => {
  const ctx = requireTenantCtx(locals);
  await requireOrgCapability(locals, 'crm', 'view');
  const response = { headers: { 'cache-control': 'private, no-store' } };
  const num = (k: string) =>
    url.searchParams.get(k) ? Number(url.searchParams.get(k)) : undefined;
  const view = url.searchParams.get('view');
  const channelFilter = url.searchParams.get('channel');
  const projection =
    !channelFilter || channelFilter === 'instagram' || view === 'conversations'
      ? await readInstagramProjection(await requireCoreCtx(locals), platform, () => {})
      : undefined;
  const hidden = projection?.includeInstagram === false ? ['instagram'] : [];
  if (channelFilter && hidden.includes(channelFilter))
    return json({ code: 'plugin_disabled' }, { ...response, status: 404 });
  // A commit notification can arrive before the tag invalidation. Honor an
  // explicit revalidation request without changing the tenant or read access.
  const fresh =
    request.headers
      .get('cache-control')
      ?.split(',')
      .some((directive) => directive.trim().toLowerCase() === 'no-cache') ?? false;

  if (url.searchParams.get('scope') === 'whatsapp' || view === 'accounts')
    return whatsappPageRead(locals, url, view, fresh, response);

  // Omnichat dock: latest thread per (channel, chat_id) across all channels.
  if (view === 'conversations') {
    const conversations = await listRecentConversations(
      ctx.tenantId,
      num('limit') ?? 25,
      num('offset') ?? 0,
      { fresh, excludeChannels: hidden },
    );
    return json({ conversations }, response);
  }

  // Omnichat dock: one conversation's messages, cached.
  if (view === 'thread') {
    const channel = url.searchParams.get('channel');
    const chatId = url.searchParams.get('chatId');
    if (!channel || !chatId) throw error(400, 'channel and chatId are required');
    const rows = await listThreadMessages(ctx.tenantId, channel, chatId, num('limit') ?? 60, {
      fresh,
    });
    return json({ messages: rows }, response);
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
    excludeChannels: hidden,
  });

  return json({ messages: rows }, response);
};
