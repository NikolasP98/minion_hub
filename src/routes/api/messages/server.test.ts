import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithBuildChannel } from '$server/gateway-channel';

const listMessages = vi.fn();
const listRecentConversations = vi.fn();
const listThreadMessages = vi.fn();
const listScopedWhatsAppConversations = vi.fn();
const listScopedWhatsAppThread = vi.fn();
const findOrgGatewayRpc = vi.fn();
const isPluginDisabledForOrg = vi.fn();
const usableWhatsAppAccounts = vi.fn();
const requireOrgCapability = vi.fn();
const hiddenChannelsFor = vi.fn();

vi.mock('$server/auth/authorize', () => ({
  requireTenantCtx: () => ({ tenantId: 'org-1' }),
}));
vi.mock('$server/auth/core-ctx', () => ({
  requireCoreCtx: async () => ({ db: {}, tenantId: 'org-1', profileId: 'prof-1' }),
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability }));
vi.mock('$server/services/messages.service', () => ({
  listMessages,
  listRecentConversations,
  listThreadMessages,
  listScopedWhatsAppConversations,
  listScopedWhatsAppThread,
}));
vi.mock('$lib/server/gateway-rpc', () => ({ findOrgGatewayRpc }));
vi.mock('$server/services/plugin-org.service', () => ({ isPluginDisabledForOrg }));
vi.mock('$server/services/crm-channels.service', () => ({ usableWhatsAppAccounts }));
vi.mock('$server/services/whatsapp-switch.service', () => ({ hiddenChannelsFor }));

const { GET } = await import('./+server');

const rpc = { gatewayId: 'gw-uuid', serverId: 'srv-legacy', call: vi.fn() };
const account = (accountId: string, extra: object = {}) => ({
  accountId,
  label: 'Front desk',
  masked: `…${accountId.slice(-3)}`,
  personal: false,
  receiveOnly: false,
  linked: true,
  sendable: true,
  ...extra,
});

/** Page-path reads carry the build channel the page rendered with (review m4); default prd. */
function invoke(query: string, headers: Record<string, string> = {}, buildChannel = 'prd') {
  const page = /(^|&)(scope=whatsapp|view=accounts)(&|$)/.test(query);
  if (page && !query.includes('buildChannel=')) query += `&buildChannel=${buildChannel}`;
  return GET!({
    locals: {},
    request: new Request('http://localhost/api/messages', { headers }),
    url: new URL(`http://localhost/api/messages?${query}`),
  } as never) as Promise<Response>;
}

beforeEach(() => {
  vi.clearAllMocks();
  findOrgGatewayRpc.mockResolvedValue(rpc);
  hiddenChannelsFor.mockResolvedValue([]);
  isPluginDisabledForOrg.mockResolvedValue(false);
  usableWhatsAppAccounts.mockResolvedValue({
    catalog: 'ok',
    accounts: [
      account('51900000663', { personal: true, receiveOnly: true }),
      account('51900000111'),
    ],
  });
  listScopedWhatsAppConversations.mockResolvedValue([]);
  listScopedWhatsAppThread.mockResolvedValue([]);
});

describe('GET /api/messages, WhatsApp page views (spec 168 contract 1)', () => {
  it('view=accounts answers the gateway of the build channel and the usable set', async () => {
    const res = await runWithBuildChannel('dev', () =>
      invoke('view=accounts&channel=whatsapp', {}, 'dev'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      gateway: { id: 'gw-uuid', channel: 'dev', label: 'Dev gateway' },
      catalog: 'ok',
      accounts: [
        account('51900000663', { personal: true, receiveOnly: true }),
        account('51900000111'),
      ],
    });
    expect(findOrgGatewayRpc).toHaveBeenCalledWith('org-1', 'dev');
    expect(isPluginDisabledForOrg).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'org-1' }),
      'gw-uuid',
      'whatsapp',
    );
    expect(requireOrgCapability).toHaveBeenCalledWith({}, 'crm', 'view');
  });

  it('with the plugin switched off, all three forms answer 404 plugin_disabled (SC-01a)', async () => {
    isPluginDisabledForOrg.mockResolvedValue(true);
    for (const q of [
      'view=accounts&channel=whatsapp',
      'view=conversations&scope=whatsapp',
      'view=thread&scope=whatsapp&accountId=51900000663&chatId=%2B51911111111',
    ]) {
      const res = await invoke(q);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: 'plugin_disabled' });
    }
    expect(usableWhatsAppAccounts).not.toHaveBeenCalled();
    expect(listScopedWhatsAppConversations).not.toHaveBeenCalled();
  });

  it('with no gateway for the build channel, answers empty with gateway null and reads nothing', async () => {
    findOrgGatewayRpc.mockResolvedValue(null);
    const accounts = await invoke('view=accounts&channel=whatsapp');
    expect(await accounts.json()).toEqual({ gateway: null, catalog: 'ok', accounts: [] });
    const list = await invoke('view=conversations&scope=whatsapp');
    expect(await list.json()).toEqual({ gateway: null, catalog: 'ok', conversations: [] });
    const thread = await invoke(
      'view=thread&scope=whatsapp&accountId=51900000663&chatId=%2B51911111111',
    );
    expect(await thread.json()).toEqual({ messages: [] });
    expect(findOrgGatewayRpc).toHaveBeenCalledWith('org-1', 'prd');
    expect(isPluginDisabledForOrg).not.toHaveBeenCalled();
    expect(usableWhatsAppAccounts).not.toHaveBeenCalled();
  });

  it('passes the catalog-unavailable fallback set through (SC-03c)', async () => {
    const fallback = [account('51900000663', { linked: null, sendable: false })];
    usableWhatsAppAccounts.mockResolvedValue({ catalog: 'unavailable', accounts: fallback });
    const res = await invoke('view=conversations&scope=whatsapp');
    expect(await res.json()).toMatchObject({ catalog: 'unavailable', conversations: [] });
    expect(listScopedWhatsAppConversations).toHaveBeenCalledWith(
      'org-1',
      { gatewayId: 'gw-uuid', serverId: 'srv-legacy', accounts: ['51900000663'] },
      25,
      0,
      { fresh: false },
    );
  });

  it('scopes the list to both gateway forms and the whole set, or one usable account', async () => {
    const row = {
      accountId: '51900000663',
      chatId: '+51911111111',
      direction: 'outbound',
      content: 'hola',
      occurredAt: 1,
      senderName: null,
      senderHandle: null,
      sendState: 'unknown',
    };
    listScopedWhatsAppConversations.mockResolvedValue([row]);
    const all = await invoke('view=conversations&scope=whatsapp', { 'cache-control': 'no-cache' });
    expect(await all.json()).toEqual({
      gateway: { id: 'gw-uuid', channel: 'prd', label: 'Production gateway' },
      catalog: 'ok',
      conversations: [row],
    });
    expect(listScopedWhatsAppConversations).toHaveBeenLastCalledWith(
      'org-1',
      { gatewayId: 'gw-uuid', serverId: 'srv-legacy', accounts: ['51900000663', '51900000111'] },
      25,
      0,
      { fresh: true },
    );
    // Review M1: the account set never bypasses its 30 s cache, even on a no-cache refresh.
    expect(usableWhatsAppAccounts).toHaveBeenLastCalledWith(expect.anything(), rpc);
    expect(usableWhatsAppAccounts.mock.lastCall).toHaveLength(2);
    await invoke('view=conversations&scope=whatsapp&accountId=51900000111&limit=10&offset=25');
    expect(listScopedWhatsAppConversations).toHaveBeenLastCalledWith(
      'org-1',
      { gatewayId: 'gw-uuid', serverId: 'srv-legacy', accounts: ['51900000111'] },
      10,
      25,
      { fresh: false },
    );
  });

  it('an account outside the usable set answers 403 account_not_usable and reads no rows', async () => {
    for (const q of [
      'view=conversations&scope=whatsapp&accountId=51999999999',
      'view=thread&scope=whatsapp&accountId=51999999999&chatId=%2B51911111111',
    ]) {
      const res = await invoke(q);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ code: 'account_not_usable' });
    }
    expect(listScopedWhatsAppConversations).not.toHaveBeenCalled();
    expect(listScopedWhatsAppThread).not.toHaveBeenCalled();
  });

  it('caps the list at 100 and the thread at 200', async () => {
    await invoke('view=conversations&scope=whatsapp&limit=5000');
    expect(listScopedWhatsAppConversations.mock.calls[0][2]).toBe(100);
    await invoke('view=thread&scope=whatsapp&accountId=51900000663&chatId=c&limit=5000');
    expect(listScopedWhatsAppThread.mock.calls[0][4]).toBe(200);
    await invoke('view=thread&scope=whatsapp&accountId=51900000663&chatId=c&limit=nope');
    expect(listScopedWhatsAppThread.mock.calls[1][4]).toBe(60);
  });

  it('the thread returns only the projected fields, with sendState as stored', async () => {
    const message = {
      clientId: 'c-1',
      direction: 'outbound',
      content: 'hola',
      occurredAt: 1,
      accountId: '51900000663',
      senderName: null,
      sendState: 'sent',
    };
    listScopedWhatsAppThread.mockResolvedValue([message]);
    const res = await invoke(
      'view=thread&scope=whatsapp&accountId=51900000663&chatId=%2B51911111111',
    );
    expect(await res.json()).toEqual({ messages: [message] });
    expect(listScopedWhatsAppThread).toHaveBeenCalledWith(
      'org-1',
      { gatewayId: 'gw-uuid', serverId: 'srv-legacy', accounts: ['51900000663'] },
      '51900000663',
      '+51911111111',
      60,
      { fresh: false },
    );
  });

  it('answers 409 gateway_changed when the page rendered with another build channel (review m4)', async () => {
    const onPrd = await invoke('view=conversations&scope=whatsapp', {}, 'dev');
    expect(onPrd.status).toBe(409);
    expect(await onPrd.json()).toEqual({ code: 'gateway_changed' });
    const onDev = await runWithBuildChannel('dev', () =>
      invoke('view=accounts&channel=whatsapp', {}, 'prd'),
    );
    expect(onDev.status).toBe(409);
    expect(findOrgGatewayRpc).not.toHaveBeenCalled();
    expect(usableWhatsAppAccounts).not.toHaveBeenCalled();
    const missing = await invoke('view=conversations&scope=whatsapp&buildChannel=');
    expect(missing.status).toBe(400);
  });

  it('a thread without accountId or chatId, or accounts for another channel, is a 400', async () => {
    expect((await invoke('view=thread&scope=whatsapp&chatId=c')).status).toBe(400);
    expect((await invoke('view=thread&scope=whatsapp&accountId=51900000663')).status).toBe(400);
    expect((await invoke('view=accounts&channel=telegram')).status).toBe(400);
  });
});

describe('GET /api/messages, existing views unchanged', () => {
  it('the dock list, dock thread and plain list read as before, without the page path', async () => {
    listRecentConversations.mockResolvedValue([]);
    listThreadMessages.mockResolvedValue([]);
    listMessages.mockResolvedValue([]);
    await invoke('view=conversations&limit=30&offset=5');
    expect(listRecentConversations).toHaveBeenCalledWith('org-1', 30, 5, {
      fresh: false,
      excludeChannels: [],
    });
    await invoke('view=thread&channel=whatsapp&chatId=%2B51911111111');
    expect(listThreadMessages).toHaveBeenCalledWith('org-1', 'whatsapp', '+51911111111', 60, {
      fresh: false,
    });
    await invoke('channel=whatsapp&accountId=51900000663&limit=10');
    expect(listMessages).toHaveBeenCalledWith('org-1', {
      channel: 'whatsapp',
      excludeChannels: [],
      chatId: undefined,
      accountId: '51900000663',
      agentId: undefined,
      since: undefined,
      until: undefined,
      limit: 10,
      offset: undefined,
    });
    expect(findOrgGatewayRpc).not.toHaveBeenCalled();
    expect(usableWhatsAppAccounts).not.toHaveBeenCalled();
  });

  it('with WhatsApp switched off the dock list drops it, and its thread and list answer 404 plugin_disabled (owner rule)', async () => {
    hiddenChannelsFor.mockResolvedValue(['whatsapp']);
    listRecentConversations.mockResolvedValue([]);
    listThreadMessages.mockResolvedValue([]);
    listMessages.mockResolvedValue([]);
    await invoke('view=conversations&limit=30');
    expect(listRecentConversations).toHaveBeenCalledWith('org-1', 30, 0, {
      fresh: false,
      excludeChannels: ['whatsapp'],
    });
    const thread = await invoke('view=thread&channel=whatsapp&chatId=%2B51911111111');
    expect(thread.status).toBe(404);
    expect(await thread.json()).toEqual({ code: 'plugin_disabled' });
    const list = await invoke('channel=whatsapp&limit=10');
    expect(list.status).toBe(404);
    expect(listThreadMessages).not.toHaveBeenCalled();
    expect(listMessages).not.toHaveBeenCalled();
    // Another channel still reads, with WhatsApp left out of the unfiltered list.
    expect((await invoke('view=thread&channel=telegram&chatId=42')).status).toBe(200);
    await invoke('limit=10');
    expect(listMessages).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ channel: undefined, excludeChannels: ['whatsapp'] }),
    );
  });
});
