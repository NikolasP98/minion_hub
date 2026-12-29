import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  findOrgGatewayRpc,
  resolveOrgGatewayRpc,
  type OrgGatewayRpc,
} from '$lib/server/gateway-rpc';
import { currentBuildChannel } from '$server/gateway-channel';
import { parseWhatsAppRecipient } from '$lib/whatsapp/recipient';
import { insertMessages, listScopedWhatsAppThread, type IngestRow } from './messages.service';
import { maskAccountId, usableWhatsAppAccounts } from './crm-channels.service';
import { isPluginDisabledForOrg } from './plugin-org.service';
import {
  classifySendResult,
  type SendCallResult,
  type SendClassification,
} from './whatsapp-send-classify';
import { claimPageSend, finalizePageSend } from './whatsapp-send-ledger';

/** The gateway accepted the message but the timeline (ledger) insert failed: it WAS sent. */
export class SentNotRecordedError extends Error {
  constructor(cause: unknown) {
    super('Message sent but not recorded on the timeline', { cause });
    this.name = 'SentNotRecordedError';
  }
}

export class SendTargetChangedError extends Error {
  constructor() {
    super('gateway_changed');
  }
}

export class InteractiveDispatchError extends Error {
  constructor(readonly result: Exclude<SendClassification, { outcome: 'accepted' }>) {
    super(result.outcome);
  }
}

async function resolveSendGateway(
  orgId: string,
  expectedGatewayId?: string | null,
): Promise<OrgGatewayRpc> {
  if (expectedGatewayId === undefined) return resolveOrgGatewayRpc(orgId);
  const gateway = await findOrgGatewayRpc(orgId);
  if ((gateway?.gatewayId ?? null) !== expectedGatewayId) throw new SendTargetChangedError();
  if (!gateway) throw new InteractiveDispatchError({ outcome: 'refused', reason: 'connect' });
  return gateway;
}

async function dispatchInteractiveMessage(gateway: OrgGatewayRpc, params: Record<string, unknown>) {
  let result: SendCallResult;
  try {
    result = { ok: true, value: await gateway.call('channels.send', params) };
  } catch (cause) {
    result = { ok: false, error: cause };
  }
  const outcome = classifySendResult(result);
  if (outcome.outcome !== 'accepted') throw new InteractiveDispatchError(outcome);
}

/** Build the outbound ledger row for a CRM-sent message. Pure → testable. */
export function buildOutboundRow(args: {
  contactId: string;
  channel: string;
  to: string;
  accountId: string | null;
  text: string;
  occurredAt: number;
  clientId?: string;
}): IngestRow {
  return {
    // channels.send does NOT record to the ledger, so this row is the single
    // source of truth for the bubble. The clientId is supplied by the UI so its
    // optimistic bubble and this row share one identity (dedup, no flicker).
    clientId: args.clientId ?? `crm-send:${args.contactId}:${args.occurredAt}`,
    direction: 'outbound',
    channel: args.channel,
    accountId: args.accountId,
    chatId: args.to,
    isGroup: false,
    senderId: args.accountId,
    senderName: null,
    senderHandle: null,
    isBot: false,
    content: args.text,
    messageId: null,
    agentId: null,
    sessionKey: null,
    success: true,
    error: null,
    occurredAt: args.occurredAt,
    metadata: { source: 'crm-compose' },
  };
}

/**
 * Send a message to a contact from the CRM detail page.
 * Resolves the recipient + originating account from the contact's identity and
 * existing thread, dispatches via the gateway, and records the outbound row so
 * it appears in the timeline immediately. `opts.accountId` replaces the
 * inferred account: a contact with no thread yet (a new door lead) infers none,
 * and automated sends must never guess which account speaks for the org.
 * `clientId` doubles as the gateway idempotency key.
 */
export async function sendContactMessage(
  ctx: CoreCtx,
  contactId: string,
  channel: string,
  text: string,
  clientId?: string,
  opts?: { accountId?: string; expectedGatewayId?: string | null },
): Promise<{ ok: true }> {
  const body = text.trim();
  if (!body) throw new Error('Message text is required');

  // Recipient + originating account resolved together in one round-trip.
  const resolved = (await withOrgCore(ctx, (tx) =>
    tx.execute(sql`
      select i.external_id as to, m.account_id as account_id
      from crm_contact_identities i
      left join lateral (
        select account_id from messages
        where org_id = ${ctx.tenantId} and channel = ${channel} and chat_id = i.external_id
        order by occurred_at desc nulls last limit 1
      ) m on true
      where i.contact_id = ${contactId} and i.channel = ${channel}
      limit 1
    `),
  )) as unknown as Array<{ to: string; account_id: string | null }>;

  const to = resolved[0]?.to;
  if (!to) throw new Error(`Contact has no ${channel} identity`);
  const accountId = opts?.accountId ?? resolved[0]?.account_id ?? null;
  const gateway = await resolveSendGateway(ctx.tenantId, opts?.expectedGatewayId);

  const dispatchParams = {
    channel,
    to,
    text: body,
    ...(accountId ? { accountId } : {}),
    idempotencyKey: clientId ?? randomUUID(),
  };
  if (opts?.expectedGatewayId === undefined) await gateway.call('channels.send', dispatchParams);
  else await dispatchInteractiveMessage(gateway, dispatchParams);

  try {
    await insertMessages(ctx.tenantId, gateway.gatewayId, [
      buildOutboundRow({
        contactId,
        channel,
        to,
        accountId,
        text: body,
        occurredAt: Date.now(),
        clientId,
      }),
    ]);
  } catch (err) {
    throw new SentNotRecordedError(err);
  }

  return { ok: true };
}

/**
 * Reply into an existing conversation thread (omnichat dock): the recipient IS
 * the chat_id (DM jid or group jid), and the originating account comes from the
 * thread's latest row. Ledger row recorded here (channels.send doesn't write it).
 */
export async function sendConversationMessage(
  ctx: CoreCtx,
  args: {
    channel: string;
    chatId: string;
    text: string;
    clientId?: string;
    expectedGatewayId?: string | null;
  },
): Promise<{ ok: true }> {
  const body = args.text.trim();
  if (!body) throw new Error('Message text is required');

  const resolved = (await withOrgCore(ctx, (tx) =>
    tx.execute(sql`
      select account_id, is_group from messages
      where org_id = ${ctx.tenantId} and channel = ${args.channel} and chat_id = ${args.chatId}
      order by occurred_at desc nulls last limit 1
    `),
  )) as unknown as Array<{
    account_id: string | null;
    is_group: boolean | null;
  }>;
  if (resolved.length === 0) throw new Error('Unknown conversation');
  const accountId = resolved[0].account_id ?? null;

  const gateway = await resolveSendGateway(ctx.tenantId, args.expectedGatewayId);
  const dispatchParams = {
    channel: args.channel,
    to: args.chatId,
    text: body,
    ...(accountId ? { accountId } : {}),
    idempotencyKey: args.clientId ?? randomUUID(),
  };
  if (args.expectedGatewayId === undefined) await gateway.call('channels.send', dispatchParams);
  else await dispatchInteractiveMessage(gateway, dispatchParams);

  const occurredAt = Date.now();
  const row: IngestRow = {
    clientId: args.clientId ?? `omni-send:${args.chatId}:${occurredAt}`,
    direction: 'outbound',
    channel: args.channel,
    accountId,
    chatId: args.chatId,
    isGroup: resolved[0].is_group,
    senderId: accountId,
    senderName: null,
    senderHandle: null,
    isBot: false,
    content: body,
    messageId: null,
    agentId: null,
    sessionKey: null,
    success: true,
    error: null,
    occurredAt,
    metadata: { source: 'omnichat-compose' },
  };
  try {
    await insertMessages(ctx.tenantId, gateway.gatewayId, [row]);
  } catch (cause) {
    if (args.expectedGatewayId === undefined) throw cause;
    throw new SentNotRecordedError(cause);
  }

  return { ok: true };
}

/** The page's send body (spec 168 contract 2), after the route's schema check. */
export interface PageSendInput {
  accountId: string;
  chatId?: string;
  to?: string;
  text: string;
  clientId: string;
  /** The build channel the page rendered with; a different current one answers 409 (review m4). */
  buildChannel: 'dev' | 'prd';
  /** The gateway the page rendered with; a lease move on the same channel answers 409 too. */
  gatewayId: string;
}

/** Status and JSON body for `POST /api/messages/send` on the page path. */
export interface PageSendResponse {
  status: number;
  body: Record<string, unknown>;
}

const PAGE_SEND_TIMEOUT_MS = 15_000;

/**
 * Send from the WhatsApp page (spec 168 FR-05, FR-06, FR-09). Every check that can fail
 * without the gateway's answer runs before the claim and writes no row; the account is
 * never substituted. Gateway text is logged with the account masked, never returned.
 */
export async function sendFromPage(ctx: CoreCtx, input: PageSendInput): Promise<PageSendResponse> {
  const fail = (status: number, code: string): PageSendResponse => ({ status, body: { code } });
  const text = input.text.trim();
  if (!text || Boolean(input.chatId) === Boolean(input.to)) return fail(400, 'invalid_request');

  // The build channel is a browser-wide cookie: another tab can flip it after this page rendered.
  if (input.buildChannel !== currentBuildChannel()) return fail(409, 'gateway_changed');

  let chatId = input.chatId?.trim() ?? '';
  if (input.to !== undefined) {
    const parsed = parseWhatsAppRecipient(input.to);
    if (!parsed) return fail(422, 'invalid_recipient');
    chatId = parsed;
  }

  const gateway = await findOrgGatewayRpc(ctx.tenantId);
  if (!gateway) return fail(503, 'gateway_unavailable');
  // Before any claim or RPC: an intent made against another gateway is never sent here.
  if (gateway.gatewayId !== input.gatewayId) return fail(409, 'gateway_changed');
  // Off means off: replies are refused too (the dock and CRM paths are unchanged).
  if (await isPluginDisabledForOrg(ctx, gateway.gatewayId, 'whatsapp'))
    return fail(404, 'plugin_disabled');

  const set = await usableWhatsAppAccounts(ctx, gateway);
  if (set.catalog !== 'ok') return fail(503, 'accounts_unavailable');
  const account = set.accounts.find((a) => a.accountId === input.accountId);
  if (!account) return fail(403, 'account_not_usable');
  const accountBody = { label: account.label, masked: account.masked };

  if (input.chatId !== undefined) {
    const scope = {
      gatewayId: gateway.gatewayId,
      serverId: gateway.serverId,
      accounts: [account.accountId],
    };
    const existing = await listScopedWhatsAppThread(
      ctx.tenantId,
      scope,
      account.accountId,
      chatId,
      1,
      { fresh: true },
    );
    if (existing.length === 0) return fail(404, 'unknown_conversation');
  }

  const claim = {
    orgId: ctx.tenantId,
    gatewayId: gateway.gatewayId,
    clientId: input.clientId,
    accountId: account.accountId,
    chatId,
    text,
    profileId: ctx.profileId ?? null,
  };
  const accepted = { outcome: 'accepted', clientId: input.clientId, account: accountBody };
  const unknown = {
    status: 202,
    body: { outcome: 'unknown', clientId: input.clientId, account: accountBody },
  };
  const claimed = await claimPageSend(claim);
  if (claimed.kind === 'conflict') return fail(409, 'client_id_conflict');
  if (claimed.kind === 'repeat')
    return claimed.outcome === 'accepted' ? { status: 200, body: accepted } : unknown;

  let answer: SendCallResult;
  try {
    answer = {
      ok: true,
      value: await gateway.call(
        'channels.send',
        {
          channel: 'whatsapp',
          to: chatId,
          text,
          accountId: account.accountId,
          idempotencyKey: input.clientId,
        },
        { timeoutMs: PAGE_SEND_TIMEOUT_MS },
      ),
    };
  } catch (error) {
    answer = { ok: false, error };
  }
  const result = classifySendResult(answer);
  // Never log the gateway text or a DB error object raw: they can carry the number or the text.
  const masked = maskAccountId(account.accountId);
  const redact = (raw: string) =>
    raw
      .replaceAll(account.accountId, masked)
      .replaceAll(chatId.replace(/^\+/, ''), maskAccountId(chatId));
  if (!answer.ok)
    console.warn('[whatsapp-page] send not accepted', {
      account: masked,
      outcome: result.outcome,
      error: redact(String((answer.error as Error)?.message ?? answer.error)),
    });

  // One in-process retry: a row left pending after the gateway took the message hides a
  // delivered message from the thread, the CRM stats and the reminder windows (review m3).
  let recorded = false;
  for (let attempt = 1; attempt <= 2 && !recorded; attempt++) {
    try {
      await finalizePageSend(claim, result);
      recorded = true;
    } catch (cause) {
      const code = (cause as { code?: unknown })?.code;
      console.error('[whatsapp-page] finalize failed', {
        account: masked,
        outcome: result.outcome,
        attempt,
        error: cause instanceof Error ? cause.name : 'unknown',
        code: typeof code === 'string' ? code : null,
      });
    }
  }
  // TODO(handoff): no sweeper finalizes a row still pending after both attempts (> 1 min).
  // Pointer: minion-meta proposals/2026-12-10-whatsapp-page-s1-open-ends.md §4.
  if (!recorded && result.outcome === 'accepted')
    return { status: 200, body: { ...accepted, recorded: false } };
  if (result.outcome === 'accepted') return { status: 200, body: accepted };
  if (result.outcome === 'unknown') return unknown;
  if (result.reason === 'connect') return fail(503, 'gateway_unavailable');
  return { status: 422, body: { code: 'refused', reason: result.reason } };
}
