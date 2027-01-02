/**
 * resolveCredentialsForUser fallback-order tests (per-org volume tenancy §3.4):
 * org-assigned gateway → PG per-user → PG system → env bootstrap.
 *
 * `gateway.org_id` is a mutable assignment (lease read-model), not ownership.
 * The hard requirement under test: with no org assignment (or no orgId), the
 * chain behaves byte-identically to the pre-tenancy behavior.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockOrg =
  vi.fn<(orgId: string, channel: string) => Promise<{ url: string; token: string } | null>>();
const mockUser =
  vi.fn<
    (
      profileId: string,
      orgId: string,
      channel: string,
    ) => Promise<{ url: string; token: string } | null>
  >();
const mockSystem =
  vi.fn<(preferredUrl?: string) => Promise<{ url: string; token: string } | null>>();
const mockTarget =
  vi.fn<
    (
      orgId: string,
      channel: string,
    ) => Promise<{ gatewayId: string; serverId?: string; url: string; token: string } | null>
  >();
vi.mock('$server/services/gateway-lease.service', () => ({
  resolveOrgChannelCredentials: (orgId: string, channel: string) => mockOrg(orgId, channel),
  resolveOrgChannelTarget: (orgId: string, channel: string) => mockTarget(orgId, channel),
}));
vi.mock('$server/services/gateway.pg.service', () => ({
  getUserGatewayCredentials: (profileId: string, orgId: string, channel: string) =>
    mockUser(profileId, orgId, channel),
  getSystemGatewayCredentials: (preferredUrl?: string) => mockSystem(preferredUrl),
}));

const { sockets, FakeSocket } = vi.hoisted(() => {
  const sockets: InstanceType<typeof FakeSocket>[] = [];
  class FakeSocket {
    sent: Array<{ id: string; method: string }> = [];
    private handlers = new Map<string, Array<(arg?: unknown) => void>>();
    constructor() {
      sockets.push(this);
    }
    on(event: string, fn: (arg?: unknown) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
      return this;
    }
    emit(event: string, arg?: unknown) {
      for (const fn of this.handlers.get(event) ?? []) fn(arg);
    }
    send(raw: string) {
      this.sent.push(JSON.parse(raw));
    }
    close() {}
  }
  return { sockets, FakeSocket };
});
vi.mock('ws', () => ({ WebSocket: FakeSocket }));

import {
  resolveCredentialsForUser,
  gatewayCall,
  gatewayCallForOrg,
  pluginsUiList,
  resolveOrgGatewayRpc,
  findOrgGatewayRpc,
} from './gateway-rpc';
import { runWithBuildChannel } from '$server/gateway-channel';

beforeEach(() => {
  vi.clearAllMocks();
  mockOrg.mockResolvedValue(null);
  mockUser.mockResolvedValue(null);
  mockSystem.mockResolvedValue(null);
  mockTarget.mockReset().mockResolvedValue(null);
});

describe('gatewayCallForOrg', () => {
  it('requires an org production gateway outside a request, without fallback', async () => {
    mockSystem.mockResolvedValue({ url: 'wss://system-gw', token: 'system-tok' });
    mockUser.mockResolvedValue({ url: 'wss://user-gw', token: 'user-tok' });
    await expect(gatewayCallForOrg('org-A', 'channels.send')).rejects.toThrow(
      'No gateway is assigned to this organization for the prd channel',
    );
    expect(mockTarget).toHaveBeenCalledWith('org-A', 'prd');
    expect(mockSystem).not.toHaveBeenCalled();
    expect(mockUser).not.toHaveBeenCalled();
  });

  it('honors the request channel unless the caller explicitly pins it', async () => {
    await runWithBuildChannel('dev', async () => {
      await expect(gatewayCallForOrg('org-A', 'playground.complete')).rejects.toThrow(
        'dev channel',
      );
      await expect(
        gatewayCallForOrg('org-A', 'channels.status', {}, { channel: 'prd' }),
      ).rejects.toThrow('prd channel');
    });
    expect(mockTarget.mock.calls).toEqual([
      ['org-A', 'dev'],
      ['org-A', 'prd'],
    ]);
  });

  it('propagates an org lookup failure without trying system credentials', async () => {
    mockTarget.mockRejectedValue(new Error('database unavailable'));
    await expect(gatewayCallForOrg('org-A', 'channels.send')).rejects.toThrow(
      'database unavailable',
    );
    expect(mockSystem).not.toHaveBeenCalled();
  });
});

describe('resolveOrgGatewayRpc', () => {
  it('returns both stamped gateway forms of the lease holder (spec 168 FR-02)', async () => {
    mockTarget.mockResolvedValue({
      gatewayId: 'gw-uuid',
      serverId: 'legacy-server',
      url: 'wss://org-gw',
      token: 'tok',
    });
    const gateway = await resolveOrgGatewayRpc('org-A', 'dev');
    expect(gateway.gatewayId).toBe('gw-uuid');
    expect(gateway.serverId).toBe('legacy-server');
    expect(mockTarget).toHaveBeenCalledWith('org-A', 'dev');
  });

  it('throws when no gateway is assigned, while findOrgGatewayRpc answers null', async () => {
    mockTarget.mockResolvedValue(null);
    await expect(resolveOrgGatewayRpc('org-A', 'prd')).rejects.toThrow(
      'No gateway is assigned to this organization for the prd channel.',
    );
    await expect(findOrgGatewayRpc('org-A', 'prd')).resolves.toBeNull();
  });
});

describe('socket error marker (spec 168 T107)', () => {
  const target = { gatewayId: 'gw', serverId: 'srv', url: 'wss://org-gw', token: 'tok' };
  const frame = (f: object) => sockets.at(-1)!.emit('message', Buffer.from(JSON.stringify(f)));

  it('a socket error after the request was dispatched carries (request sent)', async () => {
    mockTarget.mockResolvedValue(target);
    const gateway = await resolveOrgGatewayRpc('org-A', 'prd');
    const call = gateway.call('channels.send', {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    frame({ type: 'event', event: 'connect.challenge' });
    frame({ type: 'res', id: sockets[0].sent[0].id, ok: true });
    expect(sockets[0].sent[1].method).toBe('channels.send');
    sockets[0].emit('error', new Error('read ECONNRESET'));
    await expect(call).rejects.toThrow('read ECONNRESET (request sent)');
  });

  it('a socket error before dispatch keeps the plain message', async () => {
    sockets.length = 0;
    mockTarget.mockResolvedValue(target);
    const gateway = await resolveOrgGatewayRpc('org-A', 'prd');
    const call = gateway.call('channels.send', {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].emit('error', new Error('connect ECONNREFUSED'));
    const err = await call.catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('connect ECONNREFUSED');
  });
});

describe('gateway-rpc helper', () => {
  it('exports gatewayCall and pluginsUiList', () => {
    expect(typeof gatewayCall).toBe('function');
    expect(typeof pluginsUiList).toBe('function');
  });
});

describe('resolveCredentialsForUser', () => {
  it('refuses fallback credentials when a picked DEV gateway cannot be resolved', async () => {
    mockUser.mockResolvedValue({ url: 'wss://user-gw', token: 'user-tok' });
    mockSystem.mockResolvedValue({ url: 'wss://system-gw', token: 'system-tok' });
    await runWithBuildChannel(
      'dev',
      async () => {
        await expect(resolveCredentialsForUser(undefined)).rejects.toThrow('selected DEV gateway');
      },
      'stale-pick',
      () => ({ orgId: 'org-A', isAdmin: true }),
    );
    expect(mockOrg).toHaveBeenCalledWith('org-A', 'dev');
    expect(mockUser).not.toHaveBeenCalled();
    expect(mockSystem).not.toHaveBeenCalled();
  });

  it('org-assigned gateway wins when the active org has one', async () => {
    mockOrg.mockResolvedValue({ url: 'https://org-gw', token: 'org-tok' });
    mockUser.mockResolvedValue({ url: 'wss://user-gw', token: 'user-tok' });

    const creds = await resolveCredentialsForUser('p1', 'org-A');
    expect(creds).toEqual({ url: 'wss://org-gw', token: 'org-tok' });
    expect(mockOrg).toHaveBeenCalledWith('org-A', 'prd');
    expect(mockUser).not.toHaveBeenCalled();
  });

  it('falls through to the per-user chain when the org has no assignment', async () => {
    mockUser.mockResolvedValue({ url: 'wss://user-gw', token: 'user-tok' });

    const creds = await resolveCredentialsForUser('p1', 'org-A');
    expect(mockOrg).toHaveBeenCalledWith('org-A', 'prd');
    expect(mockUser).toHaveBeenCalledWith('p1', 'org-A', 'prd');
    expect(creds).toEqual({ url: 'wss://user-gw', token: 'user-tok' });
  });

  it('never consults org-scoped user credentials without an orgId', async () => {
    mockSystem.mockResolvedValue({ url: 'wss://system-gw', token: 'system-tok' });

    const creds = await resolveCredentialsForUser('p1');
    expect(mockOrg).not.toHaveBeenCalled();
    expect(mockUser).not.toHaveBeenCalled();
    expect(creds).toEqual({ url: 'wss://system-gw', token: 'system-tok' });
  });

  /**
   * The whole point of the channel work: server-side resolution must land on
   * the SAME instance the browser does. Before this, the org lookup was
   * channel-blind and the per-user fallback was newest-first — and the DEV rows
   * are the newest — so either could hand a request the protopi dev gateway.
   * Unless the caller explicitly asks for dev, every step resolves prd.
   */
  it('defaults every step to prd; dev is unreachable without asking', async () => {
    mockUser.mockResolvedValue({ url: 'wss://user-gw', token: 'user-tok' });
    await resolveCredentialsForUser('p1', 'org-A');
    expect(mockOrg).toHaveBeenCalledWith('org-A', 'prd');
    expect(mockUser).toHaveBeenCalledWith('p1', 'org-A', 'prd');
  });

  it('uses the organization DEV target for an explicit DEV call outside a request', async () => {
    mockOrg.mockResolvedValue({ url: 'wss://org-gw', token: 'org-tok' });
    await expect(resolveCredentialsForUser('p1', 'org-A', 'dev')).resolves.toMatchObject({
      url: 'wss://org-gw',
    });
    expect(mockOrg).toHaveBeenCalledWith('org-A', 'dev');
    expect(mockUser).not.toHaveBeenCalled();
  });

  it('degrades an org-lookup failure to the fallback chain instead of throwing', async () => {
    mockOrg.mockRejectedValue(new Error('pg down'));
    mockSystem.mockResolvedValue({ url: 'wss://sys-gw', token: 'sys-tok' });

    const creds = await resolveCredentialsForUser(undefined, 'org-A');
    expect(creds).toEqual({ url: 'wss://sys-gw', token: 'sys-tok' });
  });
});
