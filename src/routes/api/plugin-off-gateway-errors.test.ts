import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rpc: vi.fn(), importChannels: vi.fn() }));
const ctx = {
  tenantId: 'synthetic-org',
  gatewayId: 'synthetic-dev',
  profileId: 'synthetic-profile',
};
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async () => ctx,
  getServerCtx: async () => ctx,
}));
vi.mock('$server/auth/effective-authority', () => ({ rejectSimulatedDelegation: () => {} }));
vi.mock('$lib/server/plugin-route-access', async (original) => ({
  ...(await original<typeof import('$lib/server/plugin-route-access')>()),
  resolveCheckedChannelTarget: async () => ({ url: 'ws://127.0.0.1:1', token: 'synthetic' }),
}));
vi.mock('$lib/server/gateway-rpc', () => ({ gatewayCallToInstance: h.rpc }));
vi.mock('$server/services/channel-sync.service', () => ({
  importGatewayChannels: h.importChannels,
}));
vi.mock('$server/identity/channel-claim.service', () => ({
  startTelegramDeepLink: async () => ({ ok: true, requestId: 'synthetic', token: 'synthetic' }),
  requestOtpClaim: async () => ({
    ok: true,
    requestId: 'synthetic',
    channelUserId: 'synthetic',
    code: '000000',
  }),
}));

import { POST as verify } from './users/[id]/identities/verify-request/+server';
import { POST as telegram } from './users/[id]/identities/telegram/start/+server';
import { POST as sync } from './servers/[id]/channels/sync/+server';

function event() {
  return {
    params: { id: 'synthetic-profile' },
    locals: { user: { id: 'synthetic-profile', supabaseId: 'synthetic-profile' } },
    request: new Request('http://127.0.0.1/synthetic', {
      method: 'POST',
      body: JSON.stringify({ channel: 'whatsapp', channelUserId: 'synthetic' }),
    }),
  } as never;
}

const marker = 'synthetic-private-gateway-cause';
it.each([
  ['Telegram deep link', telegram, 'telegram is not available on this gateway'],
  ['WhatsApp OTP', verify, 'could not send the code'],
] as const)(
  'M8 hides the gateway diagnostic from the %s response',
  async (_name, handler, message) => {
    h.rpc.mockRejectedValueOnce(new Error(marker));
    await expect(handler(event())).rejects.toMatchObject({
      status: 502,
      body: { message },
    });
  },
);

it('M8 hides the gateway diagnostic from the addressed channel import', async () => {
  h.importChannels.mockRejectedValueOnce(new Error(marker));
  const response = await sync(event());
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ ok: false, error: 'channel_import_failed' });
});
