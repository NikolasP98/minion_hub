import { runWithBuildChannel } from '$server/gateway-channel';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  gateway: vi.fn(),
  resolveGateway: vi.fn(),
  insert: vi.fn(),
  thread: [] as unknown[],
  hasSingle: vi.fn(),
}));
vi.mock('./gateway.pg.service', () => ({ hasSingleOrgGateway: h.hasSingle }));
vi.mock('$server/db/with-org-core', () => ({ withOrgCore: async () => h.thread }));
const p = vi.hoisted(() => ({
  find: vi.fn(),
  call: vi.fn(),
  pluginOff: vi.fn(),
  accounts: vi.fn(),
  thread: vi.fn(),
  claim: vi.fn(),
  finalize: vi.fn(),
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  resolveOrgGatewayRpc: h.resolveGateway,
  findOrgGatewayRpc: p.find,
}));
vi.mock('./messages.service', () => ({
  insertMessages: (...a: unknown[]) => h.insert(...a),
  listScopedWhatsAppThread: p.thread,
}));
vi.mock('./plugin-org.service', () => ({ isPluginDisabledForOrg: p.pluginOff }));
vi.mock('./crm-channels.service', () => ({
  usableWhatsAppAccounts: p.accounts,
  maskAccountId: (id: string) => `…${id.slice(-3)}`,
}));
vi.mock('./whatsapp-send-ledger', () => ({ claimPageSend: p.claim, finalizePageSend: p.finalize }));

import {
  buildOutboundRow,
  sendContactMessage,
  sendConversationMessage,
  sendFromPage,
} from './crm-send.service';

const ctx = { db: null as never, tenantId: 'org-1' };

describe('sendContactMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.resolveGateway.mockReset().mockResolvedValue({ gatewayId: 'assigned-gw', call: h.gateway });
    h.thread = [{ to: '+51900000041', account_id: 'acct-thread', gateway_id: 'gw-1' }];
  });

  it('infers the account from the latest thread by default', async () => {
    await sendContactMessage(ctx, 'c1', 'whatsapp', ' hola ', 'k1');
    expect(h.resolveGateway).toHaveBeenCalledWith('org-1');
    expect(h.gateway).toHaveBeenCalledWith('channels.send', {
      channel: 'whatsapp',
      to: '+51900000041',
      text: 'hola',
      accountId: 'acct-thread',
      idempotencyKey: 'k1',
    });
    expect(h.insert.mock.calls[0]?.[1]).toBe('assigned-gw');
  });

  it('records the assigned gateway for replies instead of the historical one', async () => {
    h.thread = [{ account_id: 'acct-thread', gateway_id: 'historical-gw', is_group: true }];
    await sendConversationMessage(ctx, {
      chatId: 'group-chat',
      channel: 'whatsapp',
      text: 'hi',
      clientId: 'k2',
    });
    expect(h.resolveGateway).toHaveBeenCalledWith('org-1');
    expect(h.gateway).toHaveBeenCalledWith('channels.send', {
      channel: 'whatsapp',
      to: 'group-chat',
      text: 'hi',
      accountId: 'acct-thread',
      idempotencyKey: 'k2',
    });
    expect(h.insert).toHaveBeenCalledWith('org-1', 'assigned-gw', [
      expect.objectContaining({
        accountId: 'acct-thread',
        isGroup: true,
      }),
    ]);
  });

  it('writes no message when no org gateway is available', async () => {
    h.resolveGateway.mockRejectedValue(new Error('No assigned gateway'));
    await expect(sendContactMessage(ctx, 'c1', 'whatsapp', 'hi')).rejects.toThrow(
      'No assigned gateway',
    );
    expect(h.gateway).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('opts.accountId overrides the inferred account, also on the ledger row', async () => {
    h.thread = [{ to: '+51900000041', account_id: null, gateway_id: null }];
    await sendContactMessage(ctx, 'c1', 'whatsapp', 'hola', 'door-fu-d-c1', {
      accountId: 'acct-door',
    });
    expect(h.gateway.mock.calls[0][1]).toMatchObject({
      accountId: 'acct-door',
      idempotencyKey: 'door-fu-d-c1',
    });
    expect(h.insert.mock.calls[0][2][0]).toMatchObject({
      accountId: 'acct-door',
      clientId: 'door-fu-d-c1',
    });
  });
});

describe.each([
  [
    'CRM contact',
    (target: { orgId?: string; gatewayId?: string }) =>
      sendContactMessage(ctx, 'c1', 'whatsapp', 'hi', 'k1', { target }),
  ],
  [
    'conversation reply',
    (target: { orgId?: string; gatewayId?: string }) =>
      sendConversationMessage(ctx, { chatId: 'thread', channel: 'whatsapp', text: 'hi', target }),
  ],
] as const)('%s displayed gateway', (_name, send) => {
  beforeEach(() => {
    vi.clearAllMocks();
    const gateway = { gatewayId: 'assigned-gw', call: h.gateway };
    h.resolveGateway.mockResolvedValue(gateway);
    p.find.mockResolvedValue(gateway);
    h.thread = [{ to: 'recipient', account_id: 'acct' }];
  });

  it.each([
    { orgId: 'org-1', gatewayId: 'old-gw' },
    { orgId: 'old-org', gatewayId: 'assigned-gw' },
  ])('refuses a stale target even if the contact or thread is absent: %j', async (target) => {
    h.thread = [];
    await expect(send(target)).rejects.toThrow(/reload the page/i);
    expect(h.gateway).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('sends and records through the matching resolved target', async () => {
    await send({ orgId: 'org-1', gatewayId: 'assigned-gw' });
    expect(h.gateway).toHaveBeenCalledWith('channels.send', expect.anything());
    expect(h.insert).toHaveBeenCalledWith('org-1', 'assigned-gw', expect.anything());
  });

  it('keeps the existing resolver for a missing pair in a one-gateway org', async () => {
    h.hasSingle.mockResolvedValue(true);
    await send({});
    expect(h.resolveGateway).toHaveBeenCalledWith('org-1');
    expect(h.gateway).toHaveBeenCalledWith('channels.send', expect.anything());
    expect(h.insert).toHaveBeenCalledWith('org-1', 'assigned-gw', expect.anything());
  });

  it('refuses a missing pair in a two-gateway org', async () => {
    h.hasSingle.mockResolvedValue(false);
    await expect(send({})).rejects.toThrow(/reload the page/i);
    expect(h.gateway).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
  });
});

describe('buildOutboundRow', () => {
  it('produces a deterministic outbound ledger row for a CRM send', () => {
    const row = buildOutboundRow({
      contactId: 'c1',
      channel: 'whatsapp',
      to: '+51922286663',
      accountId: '+51906090526',
      text: '  hola  ',
      occurredAt: 1718900000000,
    });
    expect(row.clientId).toBe('crm-send:c1:1718900000000');
    expect(row.direction).toBe('outbound');
    expect(row.chatId).toBe('+51922286663');
    expect(row.accountId).toBe('+51906090526');
    expect(row.content).toBe('  hola  '); // caller trims before passing
    expect(row.isBot).toBe(false);
    expect(row.metadata).toEqual({ source: 'crm-compose' });
  });
});

describe('sendFromPage (spec 168 FR-05, FR-06, FR-09)', () => {
  const pageCtx = { db: null as never, tenantId: 'org-1', profileId: 'prof-1' };
  const clientId = '6f1c1f0e-2b8a-4c55-9a43-1d1f0c6c2a11';
  const mine = {
    accountId: '51900000663',
    label: 'Front desk',
    masked: '…663',
    personal: true,
    receiveOnly: true,
    linked: true,
    sendable: true,
  };
  const buildChannel = 'prd' as const;
  const gatewayId = 'gw-uuid';
  const reply = {
    accountId: mine.accountId,
    chatId: '+51911111111',
    text: ' hola ',
    clientId,
    buildChannel,
    gatewayId,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    p.find.mockReset().mockResolvedValue({ gatewayId: 'gw-uuid', serverId: 'srv', call: p.call });
    p.call.mockReset().mockResolvedValue({ messageId: 'wamid.1' });
    p.pluginOff.mockReset().mockResolvedValue(false);
    p.accounts.mockReset().mockResolvedValue({ catalog: 'ok', accounts: [mine] });
    p.thread.mockReset().mockResolvedValue([{ clientId: 'earlier' }]);
    p.claim.mockReset().mockResolvedValue({ kind: 'dispatch' });
    p.finalize.mockReset().mockResolvedValue(undefined);
  });

  const noRowWritten = () => {
    expect(p.claim).not.toHaveBeenCalled();
    expect(p.call).not.toHaveBeenCalled();
  };

  it('a reply claims, dispatches with a 15 s timeout and the client ID, and finalizes sent', async () => {
    expect(await sendFromPage(pageCtx, reply)).toEqual({
      status: 200,
      body: { outcome: 'accepted', clientId, account: { label: 'Front desk', masked: '…663' } },
    });
    expect(p.thread).toHaveBeenCalledWith(
      'org-1',
      { gatewayId: 'gw-uuid', serverId: 'srv', accounts: [mine.accountId] },
      mine.accountId,
      '+51911111111',
      1,
      { fresh: true },
    );
    expect(p.claim).toHaveBeenCalledWith({
      orgId: 'org-1',
      gatewayId: 'gw-uuid',
      clientId,
      accountId: mine.accountId,
      chatId: '+51911111111',
      text: 'hola',
      profileId: 'prof-1',
    });
    expect(p.call).toHaveBeenCalledWith(
      'channels.send',
      {
        channel: 'whatsapp',
        to: '+51911111111',
        text: 'hola',
        accountId: mine.accountId,
        idempotencyKey: clientId,
      },
      { timeoutMs: 15000 },
    );
    expect(p.finalize).toHaveBeenCalledWith(expect.objectContaining({ clientId }), {
      outcome: 'accepted',
      messageId: 'wamid.1',
    });
    expect(p.pluginOff).toHaveBeenCalledWith(pageCtx, 'gw-uuid', 'whatsapp');
  });

  it('no gateway answers 503 gateway_unavailable and writes no row', async () => {
    p.find.mockResolvedValue(null);
    expect(await sendFromPage(pageCtx, reply)).toEqual({
      status: 503,
      body: { code: 'gateway_unavailable' },
    });
    noRowWritten();
  });

  it('an account this person may not use answers 403 with no fall-through (SC-05)', async () => {
    const colleague = { ...reply, accountId: '51900000777' };
    expect(await sendFromPage(pageCtx, colleague)).toEqual({
      status: 403,
      body: { code: 'account_not_usable' },
    });
    noRowWritten();
  });

  it('the catalog unavailable fails closed with 503 accounts_unavailable (SC-03c)', async () => {
    p.accounts.mockResolvedValue({ catalog: 'unavailable', accounts: [mine] });
    expect((await sendFromPage(pageCtx, reply)).body).toEqual({ code: 'accounts_unavailable' });
    noRowWritten();
  });

  it('a reply to a chat with no row in scope answers 404 unknown_conversation', async () => {
    p.thread.mockResolvedValue([]);
    expect(await sendFromPage(pageCtx, reply)).toEqual({
      status: 404,
      body: { code: 'unknown_conversation' },
    });
    noRowWritten();
  });

  it('New chat needs a leading + and 8 to 15 digits (SC-09a)', async () => {
    for (const to of [
      '51911111111',
      '+5191',
      '+5191111111111111',
      '+',
      // Review M3: stripping these to digits would reach a different real number.
      '+44 (0)7700 900123',
      '+51 987 654 321 (casa 2)',
    ])
      expect(
        await sendFromPage(pageCtx, {
          accountId: mine.accountId,
          to,
          text: 'hi',
          clientId,
          buildChannel,
          gatewayId,
        }),
      ).toEqual({ status: 422, body: { code: 'invalid_recipient' } });
    expect(p.find).not.toHaveBeenCalled();
    noRowWritten();
    await sendFromPage(pageCtx, {
      accountId: mine.accountId,
      to: ' +51 911 111 111 ',
      text: 'hi',
      clientId,
      buildChannel,
      gatewayId,
    });
    expect(p.call.mock.calls[0][1]).toMatchObject({ to: '+51911111111' });
    expect(p.thread).not.toHaveBeenCalled();
  });

  it('New chat with the plugin off answers 404 plugin_disabled (SC-09c)', async () => {
    p.pluginOff.mockResolvedValue(true);
    expect(
      await sendFromPage(pageCtx, {
        accountId: mine.accountId,
        to: '+51911111111',
        text: 'hi',
        clientId,
        buildChannel,
        gatewayId,
      }),
    ).toEqual({ status: 404, body: { code: 'plugin_disabled' } });
    expect(p.pluginOff).toHaveBeenCalledWith(pageCtx, 'gw-uuid', 'whatsapp');
    noRowWritten();
  });

  it('a reply with the plugin off is refused too: off means off (review m1)', async () => {
    p.pluginOff.mockResolvedValue(true);
    expect(await sendFromPage(pageCtx, reply)).toEqual({
      status: 404,
      body: { code: 'plugin_disabled' },
    });
    noRowWritten();
  });

  it('answers 409 gateway_changed when the build channel moved since the page rendered (review m4)', async () => {
    expect(await sendFromPage(pageCtx, { ...reply, buildChannel: 'dev' })).toEqual({
      status: 409,
      body: { code: 'gateway_changed' },
    });
    expect(
      await runWithBuildChannel('dev', () =>
        sendFromPage(pageCtx, { ...reply, buildChannel: 'prd' }),
      ),
    ).toEqual({ status: 409, body: { code: 'gateway_changed' } });
    expect(p.find).not.toHaveBeenCalled();
    noRowWritten();
    expect(
      (
        await runWithBuildChannel('dev', () =>
          sendFromPage(pageCtx, { ...reply, buildChannel: 'dev' }),
        )
      ).status,
    ).toBe(200);
    expect(p.find).toHaveBeenCalledWith('org-1');
  });

  it('answers 409 gateway_changed before any claim or RPC when the lease moved on the same channel (item 118 r2)', async () => {
    // The page rendered on gw-uuid; the server now resolves gw-next on the same PRD channel.
    p.find.mockResolvedValue({ gatewayId: 'gw-next', serverId: 'srv', call: p.call });
    // A reply, a fresh Send again ID and a New chat: none is ever claimed or sent on gw-next.
    for (const input of [
      reply,
      { ...reply, clientId: '0b5d2c55-9a1f-4c3e-8d2a-6f0e1b2c3d4e' },
      {
        accountId: mine.accountId,
        to: '+51911111111',
        text: 'hi',
        clientId,
        buildChannel,
        gatewayId,
      },
    ])
      expect(await sendFromPage(pageCtx, input)).toEqual({
        status: 409,
        body: { code: 'gateway_changed' },
      });
    expect(p.pluginOff).not.toHaveBeenCalled();
    expect(p.accounts).not.toHaveBeenCalled();
    noRowWritten();
    expect((await sendFromPage(pageCtx, { ...reply, gatewayId: 'gw-next' })).status).toBe(200);
    expect(p.claim).toHaveBeenCalledWith(expect.objectContaining({ gatewayId: 'gw-next' }));
  });

  it('both or neither of chatId and to, or blank text, is a 400', async () => {
    for (const body of [
      { ...reply, to: '+51911111111' },
      { accountId: mine.accountId, text: 'x', clientId, buildChannel, gatewayId },
      { ...reply, text: '   ' },
    ])
      expect((await sendFromPage(pageCtx, body)).status).toBe(400);
    noRowWritten();
  });

  it('repeats answer from the claim without dispatching (SC-06a, SC-06e)', async () => {
    p.claim.mockResolvedValue({ kind: 'repeat', outcome: 'accepted' });
    expect((await sendFromPage(pageCtx, reply)).status).toBe(200);
    p.claim.mockResolvedValue({ kind: 'repeat', outcome: 'unknown' });
    expect(await sendFromPage(pageCtx, reply)).toEqual({
      status: 202,
      body: { outcome: 'unknown', clientId, account: { label: 'Front desk', masked: '…663' } },
    });
    p.claim.mockResolvedValue({ kind: 'conflict' });
    expect(await sendFromPage(pageCtx, reply)).toEqual({
      status: 409,
      body: { code: 'client_id_conflict' },
    });
    expect(p.call).not.toHaveBeenCalled();
    expect(p.finalize).not.toHaveBeenCalled();
  });

  it('a socket error after dispatch answers 202 unknown (SC-06b)', async () => {
    p.call.mockRejectedValue(new Error('read ECONNRESET (request sent)'));
    expect((await sendFromPage(pageCtx, reply)).status).toBe(202);
    expect(p.finalize).toHaveBeenCalledWith(expect.anything(), { outcome: 'unknown' });
  });

  it('no listener answers 422 refused and finalizes refused (SC-06c), without gateway text', async () => {
    p.call.mockRejectedValue(
      new Error(
        'gateway channels.send failed: {"code":"UNAVAILABLE","message":"Error: No active WhatsApp Web listener (account: 51900000663)."}',
      ),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await sendFromPage(pageCtx, reply)).toEqual({
      status: 422,
      body: { code: 'refused', reason: 'no_listener' },
    });
    expect(p.finalize).toHaveBeenCalledWith(expect.anything(), {
      outcome: 'refused',
      reason: 'no_listener',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('51900000663');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('51911111111');
    warn.mockRestore();
  });

  it('a connect refusal answers 503 gateway_unavailable', async () => {
    p.call.mockRejectedValue(new Error('gateway connect failed: {"code":"UNAUTHORIZED"}'));
    expect((await sendFromPage(pageCtx, reply)).body).toEqual({ code: 'gateway_unavailable' });
  });

  it('a finalize that fails once is retried in-process and answers recorded (review m3)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    p.finalize.mockRejectedValueOnce(new Error('transient'));
    expect((await sendFromPage(pageCtx, reply)).body).toEqual({
      outcome: 'accepted',
      clientId,
      account: { label: 'Front desk', masked: '…663' },
    });
    expect(p.finalize).toHaveBeenCalledTimes(2);
    expect(p.call).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('accepted by the gateway but the finalize failed twice answers recorded: false', async () => {
    p.finalize.mockRejectedValue(
      Object.assign(new Error('update messages … +51911111111 hola'), { code: '57P01' }),
    );
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await sendFromPage(pageCtx, reply)).body).toEqual({
      outcome: 'accepted',
      clientId,
      account: { label: 'Front desk', masked: '…663' },
      recorded: false,
    });
    expect(JSON.stringify(err.mock.calls)).not.toContain('51911111111');
    expect(err.mock.calls[0][1]).toMatchObject({ error: 'Error', code: '57P01' });
    expect(p.finalize).toHaveBeenCalledTimes(2);
    err.mockRestore();
  });
});
