import { beforeEach, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const h = vi.hoisted(() => ({
  list: vi.fn(),
  channel: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  publish: vi.fn(),
  signal: vi.fn(),
  pair: vi.fn(),
  query: vi.fn(),
  permit: vi.fn(),
  copies: vi.fn(),
  finalize: vi.fn(),
  call: vi.fn(),
  lease: vi.fn(),
}));
const ctx = {
  gatewayId: 'addressed-gateway',
  tenantId: 'fixture-org',
  profileId: 'fixture-profile',
};
vi.mock('$server/auth/core-ctx', () => ({
  getServerCtx: async () => ctx,
  getCoreCtx: async () => ctx,
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: async () => {} }));
vi.mock('$server/services/channel.service', () => ({
  listChannels: h.list,
  getChannel: h.channel,
  createChannel: h.create,
  updateChannel: h.update,
  deleteChannel: h.remove,
  isValidChannelType: () => true,
  isValidChannelStatus: () => true,
}));
vi.mock('$server/services/channel-publish.service', () => ({
  publishChannel: h.publish,
  signalChannelChange: h.signal,
}));
vi.mock('$server/services/org-config-sync.service', () => ({
  ensureGatewayWhatsappAccountSafe: h.pair,
}));
vi.mock('$lib/server/gateway-rpc', () => ({ resolveOrgGatewayRpc: h.lease }));
vi.mock('$server/services/whatsapp-dev-copy.service', async (original) => ({
  ...(await original<typeof import('$server/services/whatsapp-dev-copy.service')>()),
  listDevCopies: h.copies,
  issueDevCopySend: h.permit,
  finalizeDevCopyRemoval: h.finalize,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_scope: object, fn: (tx: object) => unknown) =>
    fn({ select: () => ({ from: () => ({ where: h.query }) }) }),
}));

import { GET as list, POST as create } from './+server';
import { GET as read, PUT as update, DELETE as remove } from './[channelId]/+server';
import { POST as qr } from './[channelId]/qr/+server';
import { GET as devCopies, POST as devCopyAction } from './whatsapp-dev-copies/+server';

const whatsapp = { type: 'whatsapp', id: 'fixture-wa', label: 'WA fixture', accountId: 'wa' };
const telegram = { type: 'telegram', id: 'fixture-tg', label: 'TG fixture', accountId: 'tg' };
function run(handler: (event: never) => Response | Promise<Response>, body?: object) {
  const request = new Request('http://127.0.0.1/api/servers/server/channels/fixture-wa', {
    method: body ? 'PUT' : 'GET',
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return handler({
    params: { id: 'server', channelId: whatsapp.id },
    request,
    locals: {
      user: { id: 'fixture-user', supabaseId: 'fixture-profile' },
      tenantCtx: ctx,
      authSessionId: 'fixture-session',
      buildChannel: 'dev',
    },
  } as never);
}

beforeEach(() => {
  vi.resetAllMocks();
  h.channel.mockResolvedValue(whatsapp);
  h.list.mockResolvedValue([whatsapp, telegram]);
  h.create.mockResolvedValue(whatsapp.id);
  h.lease.mockResolvedValue({ gatewayId: ctx.gatewayId, call: h.call });
  h.query.mockImplementation(() =>
    Object.assign(Promise.resolve([{ pluginId: 'whatsapp' }]), {
      limit: async () => [{ disabled: true }],
    }),
  );
});

it('lists only channels on the addressed gateway and refuses individual Off management reads', async () => {
  expect(await (await run(list)).json()).toEqual({ channels: [telegram] });
  const response = await run(read);
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ code: 'plugin_disabled' });
});

it.each([
  ['create', create, { type: 'whatsapp', label: 'fixture' }],
  ['enable', update, { enabled: true }],
  ['activate', update, { status: 'active' }],
  ['pairing status', update, { status: 'pairing' }],
  ['pairing persistence', update, { accountId: 'fixture-peer' }],
  ['QR admission', qr, {}],
] as const)('refuses Off %s before a write, publish or RPC', async (_label, handler, body) => {
  const response = await run(handler, body);
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ code: 'plugin_disabled' });
  for (const effect of [h.create, h.update, h.publish, h.pair, h.signal])
    expect(effect).not.toHaveBeenCalled();
});

it('still lets the authorized caller rename, disable and remove a known Off channel', async () => {
  expect((await run(update, { label: 'Renamed' })).status).toBe(200);
  expect((await run(update, { enabled: false })).status).toBe(200);
  expect((await run(remove)).status).toBe(200);
  expect(h.update).toHaveBeenCalledWith(ctx, whatsapp.id, { enabled: false });
  expect(h.remove).toHaveBeenCalledWith(ctx, whatsapp.id);
});

it('T033 T034 refuses Dev Copy detail and send before issuing any permit on the addressed target', async () => {
  const slot = 'dev-copy-00000000-0000-4000-8000-000000000012';
  for (const response of [
    await run(devCopies),
    await run(devCopyAction, {
      action: 'send',
      accountId: slot,
      text: 'Synthetic copy',
      to: '12025550101',
    }),
  ]) {
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'plugin_disabled' });
  }
  const dialect = new PgDialect();
  for (const [condition] of h.query.mock.calls) {
    expect(dialect.sqlToQuery(condition).params).toEqual([ctx.tenantId, ctx.gatewayId, 'whatsapp']);
  }
  expect(h.copies).not.toHaveBeenCalled();
  expect(h.permit).not.toHaveBeenCalled();
  expect(h.call).not.toHaveBeenCalled();
  h.copies.mockResolvedValue([{ accountId: slot }]);
  h.call.mockResolvedValue({ devCopy: true, cleared: true });
  expect((await run(devCopyAction, { action: 'remove', accountId: slot })).status).toBe(200);
  expect(h.finalize).toHaveBeenCalled();
  expect(h.permit).not.toHaveBeenCalled();
});

it('M2 allows unchanged Off enable, status and account fields without repeating pairing', async () => {
  const { getChannel } = await vi.importActual<typeof import('$server/services/channel.service')>(
    '$server/services/channel.service',
  );
  h.query.mockResolvedValueOnce([{ ...whatsapp, enabled: true, status: 'active' }]);
  h.channel.mockImplementationOnce(getChannel);
  const response = await run(update, {
    enabled: true,
    status: 'active',
    accountId: 'wa',
    label: 'Changed',
  });
  expect(response.status).toBe(200);
  expect(h.update).toHaveBeenCalledWith(ctx, whatsapp.id, { label: 'Changed' });
  expect(h.query).toHaveBeenCalledTimes(1);
  expect(h.pair).not.toHaveBeenCalled();
});
