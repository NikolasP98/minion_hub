import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendConversationMessage = vi.fn();
const sendFromPage = vi.fn();
const claimPageSend = vi.fn();
const hiddenChannelsFor = vi.fn();
const ctx = { db: {}, tenantId: 'org-1', profileId: 'prof-1' };

vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ctx }));
vi.mock('$server/services/crm-send.service', () => ({ sendConversationMessage, sendFromPage }));
vi.mock('$server/services/whatsapp-send-ledger', () => ({ claimPageSend }));
vi.mock('$server/services/whatsapp-switch.service', () => ({ hiddenChannelsFor }));

const { POST } = await import('./+server');

const clientId = '6f1c1f0e-2b8a-4c55-9a43-1d1f0c6c2a11';
const post = (body: unknown) =>
  POST!({
    locals: {},
    request: new Request('http://localhost/api/messages/send', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  } as never) as Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  hiddenChannelsFor.mockResolvedValue([]);
});

describe('POST /api/messages/send, the dock path (SC-06d)', () => {
  it('a dock-shaped body calls sendConversationMessage with today’s arguments and writes no claim', async () => {
    sendConversationMessage.mockResolvedValue({ ok: true });
    const res = await post({
      channel: ' whatsapp ',
      chatId: ' +51911111111 ',
      text: 'hola',
      clientId: ' k1 ',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(sendConversationMessage).toHaveBeenCalledWith(ctx, {
      channel: 'whatsapp',
      chatId: '+51911111111',
      text: 'hola',
      clientId: 'k1',
    });
    expect(sendFromPage).not.toHaveBeenCalled();
    expect(claimPageSend).not.toHaveBeenCalled();
  });

  it('keeps today’s 502 mapping and today’s 400 for a schema failure', async () => {
    sendConversationMessage.mockRejectedValue(new Error('Unknown conversation'));
    await expect(post({ channel: 'whatsapp', chatId: 'c', text: 'x' })).rejects.toMatchObject({
      status: 502,
      body: { message: 'Unknown conversation' },
    });
    await expect(post({ channel: 'whatsapp', text: 'x' })).rejects.toMatchObject({ status: 400 });
    expect(sendFromPage).not.toHaveBeenCalled();
  });

  it('with WhatsApp switched off a dock reply answers 404 plugin_disabled and sends nothing (owner rule)', async () => {
    hiddenChannelsFor.mockResolvedValue(['whatsapp']);
    const res = await post({ channel: ' whatsapp ', chatId: '+51911111111', text: 'hola' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'plugin_disabled' });
    expect(sendConversationMessage).not.toHaveBeenCalled();
    sendConversationMessage.mockResolvedValue({ ok: true });
    expect((await post({ channel: 'telegram', chatId: '42', text: 'hola' })).status).toBe(200);
  });
});

describe('POST /api/messages/send, the page path (spec 168 contract 2)', () => {
  const reply = {
    channel: 'whatsapp',
    accountId: '51900000663',
    chatId: '+51911111111',
    text: 'hola',
    clientId,
    buildChannel: 'prd',
    gatewayId: 'gw-uuid',
  };

  it('a body with accountId goes to sendFromPage and answers its status and body', async () => {
    const cases: Array<[number, Record<string, unknown>]> = [
      [200, { outcome: 'accepted', clientId, account: { label: 'Front desk', masked: '…663' } }],
      [202, { outcome: 'unknown', clientId, account: { label: 'Front desk', masked: '…663' } }],
      [403, { code: 'account_not_usable' }],
      [404, { code: 'plugin_disabled' }],
      [404, { code: 'unknown_conversation' }],
      [409, { code: 'client_id_conflict' }],
      [409, { code: 'gateway_changed' }],
      [422, { code: 'invalid_recipient' }],
      [422, { code: 'refused', reason: 'no_listener' }],
      [503, { code: 'accounts_unavailable' }],
      [503, { code: 'gateway_unavailable' }],
    ];
    for (const [status, body] of cases) {
      sendFromPage.mockResolvedValueOnce({ status, body });
      const res = await post(reply);
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(body);
    }
    expect(sendFromPage).toHaveBeenCalledWith(ctx, reply);
    expect(sendConversationMessage).not.toHaveBeenCalled();
  });

  it('New chat passes `to` through', async () => {
    sendFromPage.mockResolvedValue({ status: 200, body: {} });
    const { chatId: _chat, ...rest } = reply;
    await post({ ...rest, to: '+51911111111' });
    expect(sendFromPage).toHaveBeenCalledWith(ctx, { ...rest, to: '+51911111111' });
  });

  it('answers 400 invalid_request without sending for a bad page body', async () => {
    const { chatId: _chat, ...noTarget } = reply;
    for (const body of [
      { ...reply, clientId: 'not-a-uuid' },
      { ...reply, clientId: '6f1c1f0e-2b8a-1c55-9a43-1d1f0c6c2a11' }, // v1, not v4
      { ...reply, to: '+51911111111' }, // both chatId and to
      noTarget, // neither
      { ...reply, text: '' },
      { ...reply, channel: 'telegram' },
      { channel: 'whatsapp', to: '+51911111111', text: 'hola', clientId }, // to without accountId
      { ...reply, buildChannel: undefined }, // the page names the build channel it rendered with
      { ...reply, buildChannel: 'staging' },
      { ...reply, gatewayId: undefined }, // and the gateway it rendered with (item 118 r2)
      { ...reply, gatewayId: '' },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: 'invalid_request' });
    }
    expect(sendFromPage).not.toHaveBeenCalled();
    expect(sendConversationMessage).not.toHaveBeenCalled();
  });
});
