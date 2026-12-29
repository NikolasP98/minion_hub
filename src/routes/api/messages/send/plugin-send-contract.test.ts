import { error } from '@sveltejs/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithBuildChannel } from '$server/gateway-channel';

const h = vi.hoisted(() => ({
  ctx: vi.fn(),
  capability: vi.fn(),
  switchState: vi.fn(),
  singleOff: vi.fn(),
  gateway: vi.fn(),
  dispatch: vi.fn(),
  sql: vi.fn(),
  insert: vi.fn(),
  accounts: vi.fn(),
  claim: vi.fn(),
  finalize: vi.fn(),
}));

vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: h.ctx }));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: h.capability }));
vi.mock('$server/services/plugin-org.service', async (actual) => ({
  ...(await actual<typeof import('$server/services/plugin-org.service')>()),
  resolveOrgPluginState: h.switchState,
  isPluginDisabledForOrg: h.singleOff,
}));
vi.mock('$lib/server/gateway-rpc', () => ({
  resolveOrgGatewayRpc: h.gateway,
  findOrgGatewayRpc: h.gateway,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_scope: object, fn: (tx: object) => unknown) => fn({ execute: h.sql }),
}));
vi.mock('$server/services/messages.service', () => ({
  insertMessages: h.insert,
  listScopedWhatsAppThread: async () => [{}],
}));
vi.mock('$server/services/crm-channels.service', () => ({
  maskAccountId: () => 'fixture',
  usableWhatsAppAccounts: h.accounts,
}));
vi.mock('$server/services/whatsapp-send-ledger', () => ({
  claimPageSend: h.claim,
  finalizePageSend: h.finalize,
}));

import { POST as send } from './+server';
import { POST as contact } from '../../crm/contacts/[id]/message/+server';

const ctx = { db: {}, tenantId: 'fixture-org', profileId: 'fixture-profile' };
const gateway = { gatewayId: 'fixture-dev', serverId: 'server-dev', call: h.dispatch };
const peer = '12025550101@s.whatsapp.net';
const clientId = '00000000-0000-4000-8000-000000000001';

function post(surface: 'contact' | 'dock' | 'native', channel = 'whatsapp', authenticated = true) {
  const path = surface === 'contact' ? '/api/crm/contacts/fixture/message' : '/api/messages/send';
  const common = { channel, text: 'Synthetic message', clientId };
  const body =
    surface === 'native'
      ? {
          ...common,
          accountId: 'fixture-wa',
          chatId: peer,
          buildChannel: 'dev',
          gatewayId: gateway.gatewayId,
        }
      : surface === 'dock'
        ? { ...common, chatId: peer }
        : common;
  const handler = surface === 'contact' ? contact : send;
  const request = new Request(`http://127.0.0.1${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const locals = authenticated
    ? { user: { id: 'fixture-user', supabaseId: ctx.profileId }, tenantCtx: ctx }
    : {};
  return runWithBuildChannel('dev', () =>
    handler({ request, locals, params: { id: 'fixture' } } as never),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  h.ctx.mockResolvedValue(ctx);
  h.switchState.mockResolvedValue({ target: gateway, off: [] });
  h.singleOff.mockResolvedValue(false);
  h.gateway.mockResolvedValue(gateway);
  h.sql.mockResolvedValue([{ to: peer, account_id: 'fixture-wa', is_group: false }]);
  h.accounts.mockResolvedValue({
    catalog: 'ok',
    accounts: [{ accountId: 'fixture-wa', label: 'Synthetic', masked: '…qa' }],
  });
  h.claim.mockResolvedValue({ kind: 'claimed' });
  h.dispatch.mockResolvedValue({ messageId: 'fixture-message' });
  h.insert.mockResolvedValue({ accepted: 1 });
  h.finalize.mockResolvedValue(undefined);
});

describe.each(['contact', 'dock', 'native'] as const)('%s interactive send contract', (surface) => {
  it('reports gateway acceptance including when the ledger cannot record the send', async () => {
    const response = await post(surface);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'accepted' });
    h.insert.mockRejectedValue(new Error('fixture ledger unavailable'));
    h.finalize.mockRejectedValue(new Error('fixture ledger unavailable'));
    const second = await post(surface);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ outcome: 'accepted', recorded: false });
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it('distinguishes a definite refusal from transport loss after dispatch', async () => {
    h.dispatch.mockRejectedValueOnce(
      new Error('gateway channels.send failed: {"code":"INVALID_REQUEST"}'),
    );
    const refused = await post(surface);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ code: 'refused', reason: 'invalid' });
    h.dispatch.mockRejectedValueOnce(new Error('gateway connection closed (request sent)'));
    const lost = await post(surface);
    expect(lost.status).toBe(202);
    expect(await lost.json()).toMatchObject({ outcome: 'unknown' });
    expect(h.insert).not.toHaveBeenCalled();
  });

  it('refuses an Off channel before dispatch, claim or write', async () => {
    h.switchState.mockResolvedValue({ target: gateway, off: ['whatsapp'] });
    h.singleOff.mockResolvedValue(true);
    const response = await post(surface);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'plugin_disabled' });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
  });

  it('rejects a drifted gateway before dispatch and keeps the typed 409', async () => {
    h.gateway.mockResolvedValue({ ...gateway, gatewayId: 'new-holder' });
    h.singleOff.mockResolvedValue(true);
    const response = await post(surface);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'gateway_changed' });
    expect(h.singleOff).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
  });
});

it('distinguishes unauthenticated, RBAC and no-active-org requests before dispatch', async () => {
  await expect(post('dock', 'whatsapp', false)).rejects.toMatchObject({ status: 401 });
  h.capability.mockImplementationOnce(() => {
    throw error(403);
  });
  await expect(post('dock')).rejects.toMatchObject({ status: 403 });
  h.ctx.mockResolvedValueOnce(null);
  const noOrg = await post('dock');
  expect(noOrg.status).toBe(404);
  expect(await noOrg.json()).toEqual({ code: 'plugin_disabled' });
  expect(h.dispatch).not.toHaveBeenCalled();
});

it.each([
  ['meta-graph', ['whatsapp-cloud', 'messenger', 'instagram'], ['whatsapp']],
  ['whatsapp', ['whatsapp'], ['whatsapp-cloud', 'messenger', 'instagram']],
] as const)(
  'T022 W0-9 turns off only the %s send transports',
  async (plugin, refused, retained) => {
    h.switchState.mockResolvedValue({ target: gateway, off: [plugin] });
    for (const channel of refused) {
      for (const surface of ['dock', 'contact'] as const) {
        const response = await post(surface, channel);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ code: 'plugin_disabled' });
      }
    }
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
    for (const channel of retained) {
      for (const surface of ['dock', 'contact'] as const) {
        const response = await post(surface, channel);
        expect(response.status).toBe(200);
      }
    }
    expect(h.dispatch.mock.calls.map(([, params]) => params.channel)).toEqual(
      retained.flatMap((id) => [id, id]),
    );
  },
);
