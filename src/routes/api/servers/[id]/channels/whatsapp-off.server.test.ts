import { beforeEach, describe, expect, it, vi } from 'vitest';

// Spec 168 owner rule: with WhatsApp switched off for (organisation, this gateway) the
// gateway-scoped channel routes neither list, read, change, pair nor delete a WhatsApp account.
const ctx = {
  db: {},
  tenantId: 'org-1',
  profileId: 'prof-1',
  gatewayId: 'gw-1',
  serverId: 'srv-1',
};
const calls = vi.hoisted(() => ({
  off: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  assignments: vi.fn(),
  unassign: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({ getServerCtx: async () => ctx }));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: vi.fn() }));
vi.mock('$server/services/plugin-org.service', () => ({ isPluginDisabledForOrg: calls.off }));
vi.mock('$server/services/whatsapp-page.service', () => ({ resolveWhatsAppPageTarget: vi.fn() }));
vi.mock('$server/services/channel-publish.service', () => ({
  publishChannel: vi.fn(),
  signalChannelChange: vi.fn(),
}));
vi.mock('$server/services/org-config-sync.service', () => ({
  ensureGatewayWhatsappAccountSafe: vi.fn(),
}));
vi.mock('$server/services/channel.service', () => ({
  listChannels: calls.list,
  getChannel: calls.get,
  createChannel: calls.create,
  updateChannel: calls.update,
  deleteChannel: calls.remove,
  isValidChannelType: () => true,
  isValidChannelStatus: () => true,
  listChannelAssignments: calls.assignments,
  assignChannel: vi.fn(),
  unassignChannel: calls.unassign,
  isValidTargetType: () => true,
}));

const list = await import('./+server');
const one = await import('./[channelId]/+server');
const qr = await import('./[channelId]/qr/+server');
const assignments = await import('./[channelId]/assignments/+server');

const wa = { id: 'ch-wa', type: 'whatsapp', label: 'Front desk' };
const tg = { id: 'ch-tg', type: 'telegram', label: 'Bot' };
const event = (channelId: string, body?: object) =>
  ({
    locals: {},
    params: { id: 'srv-1', channelId },
    url: new URL('http://localhost/x?assignmentId=a1'),
    request: new Request('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  calls.list.mockResolvedValue([wa, tg]);
  calls.get.mockImplementation(async (_ctx: unknown, id: string) => (id === wa.id ? wa : tg));
  calls.assignments.mockResolvedValue([]);
});

describe('gateway channel routes with WhatsApp switched off', () => {
  it('lists only the other channels and reads the switch for this organisation and gateway', async () => {
    calls.off.mockResolvedValue(true);
    const res = await list.GET!(event(''));
    expect((await res.json()).channels).toEqual([tg]);
    expect(calls.off).toHaveBeenCalledWith(ctx, 'gw-1', 'whatsapp');
  });

  it('answers 404 for a WhatsApp account read, change, pairing, assignments, delete or create', async () => {
    calls.off.mockResolvedValue(true);
    await expect(one.GET!(event(wa.id))).rejects.toMatchObject({ status: 404 });
    await expect(one.PUT!(event(wa.id, { label: 'x' }))).rejects.toMatchObject({ status: 404 });
    await expect(qr.POST!(event(wa.id))).rejects.toMatchObject({ status: 404 });
    await expect(assignments.GET!(event(wa.id))).rejects.toMatchObject({ status: 404 });
    await expect(assignments.DELETE!(event(wa.id))).rejects.toMatchObject({ status: 404 });
    expect((await one.DELETE!(event(wa.id))).status).toBe(404);
    await expect(list.POST!(event('', { type: 'whatsapp', label: 'New' }))).rejects.toMatchObject({
      status: 404,
    });
    expect(calls.update).not.toHaveBeenCalled();
    expect(calls.remove).not.toHaveBeenCalled();
    expect(calls.create).not.toHaveBeenCalled();
    // Telegram on the same gateway is untouched, and its delete is scoped to its own channel.
    expect((await one.GET!(event(tg.id))).status).toBe(200);
    expect((await assignments.GET!(event(tg.id))).status).toBe(200);
    expect((await assignments.DELETE!(event(tg.id))).status).toBe(200);
    expect(calls.unassign).toHaveBeenCalledExactlyOnceWith(ctx, tg.id, 'a1');
  });

  it('with the switch on, WhatsApp accounts list and read as before', async () => {
    calls.off.mockResolvedValue(false);
    expect((await (await list.GET!(event(''))).json()).channels).toEqual([wa, tg]);
    expect((await one.GET!(event(wa.id))).status).toBe(200);
  });
});
