import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  switchRead: vi.fn(),
  attachLegacy: vi.fn(),
  otp: vi.fn(),
  verify: vi.fn(),
  attach: vi.fn(),
  claimChannel: vi.fn(),
  startTelegram: vi.fn(),
  getClaim: vi.fn(),
  resolveTelegram: vi.fn(),
  call: vi.fn(),
}));

vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async () => ({ tenantId: 'fixture-org', db: {} }),
}));
vi.mock('$server/services/plugin-org.service', async (actual) => ({
  ...(await actual<typeof import('$server/services/plugin-org.service')>()),
  resolveOrgPluginState: h.switchRead,
}));
vi.mock('$server/services/identity.service', () => ({
  attachIdentity: h.attachLegacy,
  listIdentities: vi.fn(),
}));
vi.mock('$server/identity/channel-claim.service', () => ({
  requestOtpClaim: h.otp,
  verifyOtpClaim: h.verify,
  attachChannelIdentitySupabase: h.attach,
  getOwnedClaimChannel: h.claimChannel,
  startTelegramDeepLink: h.startTelegram,
  getClaim: h.getClaim,
  resolveTelegramDeepLink: h.resolveTelegram,
}));
vi.mock('$lib/server/gateway-rpc', () => ({ gatewayCall: h.call, gatewayCallToInstance: h.call }));

import { POST as manual } from './+server';
import { POST as requestCode } from './verify-request/+server';
import { POST as confirmCode } from './verify-confirm/+server';
import { POST as startTelegram } from './telegram/start/+server';
import { GET as claimStatus } from './claim/[requestId]/+server';

const id = 'fixture-user';
const requestId = 'c4c55501-5d95-4c6a-91c2-70cacbb32e55';
const locals = {
  user: { id, supabaseId: 'fixture-profile', role: 'admin' },
  tenantCtx: { tenantId: 'fixture-org' },
};

beforeEach(() => {
  vi.resetAllMocks();
  h.switchRead.mockResolvedValue({
    target: { gatewayId: 'fixture-gateway', url: 'ws://127.0.0.1:19991', token: 'fixture' },
    off: ['whatsapp', 'telegram'],
  });
  h.attachLegacy.mockResolvedValue('identity');
  h.otp.mockResolvedValue({ ok: true, code: '010101', requestId });
  h.verify.mockResolvedValue({ ok: true, channel: 'whatsapp', channelUserId: '12025550101' });
  h.startTelegram.mockResolvedValue({ ok: true, token: 'fixture', requestId });
  h.claimChannel.mockResolvedValue('whatsapp');
  h.attach.mockResolvedValue({ ok: true, id: 'fixture' });
  h.call.mockResolvedValue({ botUsername: 'Synthetic' });
});

describe('Off identity operations (Spec 208)', () => {
  it.each([
    ['manual attachment', manual, { channel: 'whatsapp', channelUserId: '12025550101' }],
    ['OTP request', requestCode, { channel: 'whatsapp', channelUserId: '12025550101' }],
    [
      'OTP request before the Telegram-specific 400',
      requestCode,
      { channel: 'telegram', channelUserId: '99101' },
    ],
    ['OTP confirmation', confirmCode, { requestId, code: '010101' }],
    ['Telegram start', startTelegram, {}],
  ] as const)('refuses %s before a mutation or RPC', async (_label, handler, body) => {
    const request = new Request('http://127.0.0.1/identity', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const response = await handler({ request, locals, params: { id } } as never);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'plugin_disabled' });
    for (const effect of [h.attachLegacy, h.otp, h.verify, h.attach, h.startTelegram, h.call])
      expect(effect).not.toHaveBeenCalled();
  });

  it.each(['expired', 'pending', 'done'])(
    'refuses an owned claim in %s without attaching or polling',
    async (state) => {
      h.claimChannel.mockResolvedValue('telegram');
      h.getClaim.mockResolvedValue({
        state,
        channel: 'telegram',
        method: 'deeplink',
        token: 'fixture',
      });
      const response = await claimStatus({ locals, params: { id, requestId } } as never);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ code: 'plugin_disabled' });
      expect(h.claimChannel).toHaveBeenCalledWith({
        supabaseId: locals.user.supabaseId,
        requestId,
      });
      expect(h.resolveTelegram).not.toHaveBeenCalled();
      expect(h.attach).not.toHaveBeenCalled();
      expect(h.call).not.toHaveBeenCalled();
    },
  );
});
