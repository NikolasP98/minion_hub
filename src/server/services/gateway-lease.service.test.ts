/**
 * Lease resolver + balancer (spec 2026-07-19 §WP-F).
 *
 * The three things that must not regress, in the order they matter:
 *   1. fail CLOSED on authorization (no row for the channel ⇒ null, always),
 *   2. SINGLE WRITER (the lease is the mutex; a live lease is never stolen),
 *   3. fail OPEN on health, loudly (nothing healthy ⇒ still an endpoint, but
 *      flagged, and never a silent claim that state moved).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withRequestMemo } from '$server/db/request-memo';

const candidates = vi.fn();
vi.mock('./gateway.pg.service', () => ({
  listChannelCandidates: (...args: unknown[]) => candidates(...args),
}));

/** Minimal stand-in for the pg driver: each `execute` pops a queued result, and
 *  every statement is recorded so the mutex predicate can be asserted. */
const sqlLog: string[] = [];
let results: unknown[] = [];
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    execute: (q: { queryChunks?: unknown[] } | unknown) => {
      sqlLog.push(JSON.stringify(q));
      const next = results.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next ?? []);
    },
  }),
}));

const probe = vi.fn();
const sockets: Array<{
  terminated: number;
  emit: (event: string) => void;
}> = [];
let autoCloseSockets = true;
vi.mock('ws', () => ({
  WebSocket: class {
    constructor(public url: string) {
      sockets.push(this);
      queueMicrotask(() => {
        const ok = probe(this.url);
        if (ok === 'pending') return;
        this.emit(ok ? 'open' : 'error');
      });
    }
    h: Record<string, (() => void)[]> = {};
    terminated = 0;
    on(evt: string, fn: () => void) {
      (this.h[evt] ??= []).push(fn);
    }
    off(evt: string, fn: () => void) {
      this.h[evt] = (this.h[evt] ?? []).filter((candidate) => candidate !== fn);
    }
    emit(evt: string) {
      for (const fn of [...(this.h[evt] ?? [])]) fn();
    }
    terminate() {
      this.terminated++;
      if (autoCloseSockets) queueMicrotask(() => this.emit('close'));
    }
    close() {
      if (autoCloseSockets) queueMicrotask(() => this.emit('close'));
    }
  },
}));

const A = {
  gatewayId: '11111111-1111-1111-1111-111111111111',
  serverId: 'srv-a',
  name: 'a',
  url: 'wss://a',
  token: 't',
};
const B = {
  gatewayId: '22222222-2222-2222-2222-222222222222',
  serverId: 'srv-b',
  name: 'b',
  url: 'wss://b',
  token: 't',
};
const ORG = '33333333-3333-3333-3333-333333333333';

beforeEach(() => {
  vi.clearAllMocks();
  sqlLog.length = 0;
  results = [];
  probe.mockReturnValue(true);
  sockets.length = 0;
  autoCloseSockets = true;
});

afterEach(() => vi.useRealTimers());

describe('resolveChannelEndpoint — fail closed', () => {
  it('returns null when the org has no row for the channel', async () => {
    candidates.mockResolvedValue([]);
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    expect(await resolveChannelEndpoint(ORG, 'dev')).toBeNull();
  });

  it('returns null without touching the DB when there is no active org', async () => {
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    expect(await resolveChannelEndpoint(null, 'prd')).toBeNull();
    expect(candidates).not.toHaveBeenCalled();
  });
});

describe('resolveChannelEndpoint — one read per GET request', () => {
  const lease = (gatewayId: string) => [{ gateway_id: gatewayId, live: true, healthy: true }];

  it('serves every display of one request from one read and reads again for the next request', async () => {
    candidates.mockResolvedValue([A, B]);
    results = [lease(A.gatewayId), lease(B.gatewayId)];
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    const both = () =>
      withRequestMemo(() =>
        Promise.all([resolveChannelEndpoint(ORG, 'prd'), resolveChannelEndpoint(ORG, 'prd')]),
      );
    expect((await both()).map((r) => r?.serverId)).toEqual(['srv-a', 'srv-a']);
    expect(candidates).toHaveBeenCalledTimes(1);
    expect((await both()).map((r) => r?.serverId)).toEqual(['srv-b', 'srv-b']);
  });

  it('never serves a gateway call from the display read', async () => {
    candidates.mockResolvedValue([A, B]);
    results = [lease(A.gatewayId), lease(B.gatewayId)];
    const { resolveChannelEndpoint, resolveOrgChannelTarget } =
      await import('./gateway-lease.service');
    await withRequestMemo(async () => {
      expect((await resolveChannelEndpoint(ORG, 'prd'))?.serverId).toBe('srv-a');
      expect((await resolveOrgChannelTarget(ORG, 'prd'))?.serverId).toBe('srv-b');
    });
  });
});

describe('resolveChannelEndpoint — lease is authority', () => {
  it('honours a live lease instead of the first candidate', async () => {
    candidates.mockResolvedValue([A, B]);
    results = [[{ gateway_id: B.gatewayId, live: true, healthy: true }]];
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    const r = await resolveChannelEndpoint(ORG, 'prd');
    expect(r?.serverId).toBe('srv-b');
    // A live lease must not trigger an acquire — that is the single-writer rule.
    expect(sqlLog).toHaveLength(1);
  });

  it('ignores a lease pointing at a row the org no longer has', async () => {
    candidates.mockResolvedValue([A]);
    results = [
      [{ gateway_id: B.gatewayId, live: true, healthy: true }],
      [{ gateway_id: A.gatewayId }],
    ];
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    expect((await resolveChannelEndpoint(ORG, 'prd'))?.serverId).toBe('srv-a');
  });

  it('acquires with a predicate that only beats an EXPIRED incumbent', async () => {
    candidates.mockResolvedValue([A, B]);
    results = [[], [{ gateway_id: A.gatewayId }]];
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    await resolveChannelEndpoint(ORG, 'prd');
    expect(sqlLog[1]).toContain('expires_at <= now()');
  });

  it('yields to the winner when it loses the acquire race', async () => {
    candidates.mockResolvedValue([A, B]);
    results = [
      [], // no lease
      [], // acquire returned 0 rows -> someone else holds it
      [{ gateway_id: B.gatewayId, live: true, healthy: null }], // re-read
    ];
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    expect((await resolveChannelEndpoint(ORG, 'prd'))?.serverId).toBe('srv-b');
  });

  it('degrades to deterministic ordering when gateway_lease does not exist yet', async () => {
    candidates.mockResolvedValue([A, B]);
    results = [new Error('relation "gateway_lease" does not exist'), new Error('same')];
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    expect((await resolveChannelEndpoint(ORG, 'prd'))?.serverId).toBe('srv-a');
  });
});

/**
 * The regression this closes. `getOrgAssignedGatewayCredentials(orgId)` had no
 * notion of channel: it read every row for the org `order by created_at` and
 * took the first one carrying a token. Once PINONITE got a dev row and a prd
 * row IN THE SAME TRANSACTION their `created_at` tied, the tiebreak was
 * Postgres heap order, and a server-side RPC could resolve to the protopi DEV
 * gateway while the browser sat on netcup PRD.
 *
 * `resolveOrgChannelCredentials` resolves for an EXPLICIT channel through the
 * same lease the browser's endpoint comes from, so a tie can no longer decide
 * which gateway a request hits.
 */
describe('resolveOrgChannelCredentials — a tie must not pick the gateway', () => {
  /** Both rows created at the same instant; only `channel` tells them apart. */
  const DEV = { ...A, name: 'protopi-dev', url: 'wss://protopi' };
  const PRD = { ...B, name: 'netcup-prd', url: 'wss://netcup' };
  const byChannel = (_org: string, channel: string) => [channel === 'dev' ? DEV : PRD];

  it('resolves prd to the PRD instance, never the dev one', async () => {
    candidates.mockImplementation(byChannel);
    results = [[], [{ gateway_id: PRD.gatewayId }]];
    const { resolveOrgChannelCredentials } = await import('./gateway-lease.service');
    expect(await resolveOrgChannelCredentials(ORG, 'prd')).toEqual({
      url: 'wss://netcup',
      token: 't',
    });
  });

  it('is stable across repeated calls (no arbitrary tiebreak left)', async () => {
    candidates.mockImplementation(byChannel);
    const { resolveOrgChannelCredentials } = await import('./gateway-lease.service');
    const urls: (string | undefined)[] = [];
    for (let i = 0; i < 3; i += 1) {
      results = [[], [{ gateway_id: PRD.gatewayId }]];
      urls.push((await resolveOrgChannelCredentials(ORG, 'prd'))?.url);
    }
    expect(urls).toEqual(['wss://netcup', 'wss://netcup', 'wss://netcup']);
  });

  it('reaches dev ONLY when dev is asked for explicitly', async () => {
    candidates.mockImplementation(byChannel);
    results = [[], [{ gateway_id: DEV.gatewayId }]];
    const { resolveOrgChannelCredentials } = await import('./gateway-lease.service');
    expect((await resolveOrgChannelCredentials(ORG, 'dev'))?.url).toBe('wss://protopi');
  });

  it('fails closed rather than borrowing the other channel', async () => {
    candidates.mockResolvedValue([]); // FACES: prd row only, asked for dev
    const { resolveOrgChannelCredentials } = await import('./gateway-lease.service');
    expect(await resolveOrgChannelCredentials(ORG, 'dev')).toBeNull();
    expect(await resolveOrgChannelCredentials(null, 'prd')).toBeNull();
  });
});

describe('revalidateChannelLease — health', () => {
  it('renews the lease when the holder still accepts a WS upgrade', async () => {
    candidates.mockResolvedValue([A, B]);
    results = [
      [{ gateway_id: A.gatewayId, live: true, healthy: null }],
      [{ gateway_id: A.gatewayId }],
    ];
    const { revalidateChannelLease } = await import('./gateway-lease.service');
    const r = await revalidateChannelLease(ORG, 'prd');
    expect(r).toMatchObject({ serverId: 'srv-a', healthy: true, stateMoved: false });
  });

  it('flips to a healthy instance when the holder refuses the upgrade', async () => {
    candidates.mockResolvedValue([A, B]);
    probe.mockImplementation((url: string) => url === 'wss://b');
    results = [
      [{ gateway_id: A.gatewayId, live: true, healthy: true }], // read
      [], // expire
      [{ gateway_id: B.gatewayId }], // acquire
    ];
    const { revalidateChannelLease } = await import('./gateway-lease.service');
    const r = await revalidateChannelLease(ORG, 'prd');
    expect(r?.serverId).toBe('srv-b');
    expect(sqlLog[1]).toContain('expires_at = now()');
  });

  it('never claims state followed the failover', async () => {
    candidates.mockResolvedValue([A, B]);
    probe.mockImplementation((url: string) => url === 'wss://b');
    results = [
      [{ gateway_id: A.gatewayId, live: true, healthy: true }],
      [],
      [{ gateway_id: B.gatewayId }],
    ];
    const { revalidateChannelLease } = await import('./gateway-lease.service');
    expect((await revalidateChannelLease(ORG, 'prd'))?.stateMoved).toBe(false);
  });

  it('fails OPEN on health: returns the holder flagged unhealthy, not null', async () => {
    candidates.mockResolvedValue([A, B]);
    probe.mockReturnValue(false);
    results = [[{ gateway_id: A.gatewayId, live: true, healthy: true }], []];
    const { revalidateChannelLease } = await import('./gateway-lease.service');
    const r = await revalidateChannelLease(ORG, 'prd');
    // "you have no gateways" would read as a permissions bug; "DEV is down" is the truth.
    expect(r).toMatchObject({ serverId: 'srv-a', healthy: false });
  });

  it('still fails CLOSED on authorization, however unhealthy things are', async () => {
    candidates.mockResolvedValue([]);
    probe.mockReturnValue(false);
    const { revalidateChannelLease } = await import('./gateway-lease.service');
    expect(await revalidateChannelLease(ORG, 'dev')).toBeNull();
  });
});

describe('probeWsUpgrade', () => {
  it('is true only on a completed upgrade — an HTTP 200 is not evidence', async () => {
    const { probeWsUpgrade } = await import('./gateway-lease.service');
    probe.mockReturnValue(true);
    expect(await probeWsUpgrade('wss://ok')).toBe(true);
    probe.mockReturnValue(false);
    expect(await probeWsUpgrade('wss://serves-health-200-but-refuses-upgrade')).toBe(false);
  });

  it('constructs no socket when its owner is already aborted', async () => {
    const { probeWsUpgrade } = await import('./gateway-lease.service');
    const controller = new AbortController();
    controller.abort();

    await expect(probeWsUpgrade('wss://never-open', 100, controller.signal)).resolves.toBe(false);
    expect(sockets).toHaveLength(0);
  });

  it('terminates a connecting socket and settles only after close is observed', async () => {
    const { probeWsUpgrade } = await import('./gateway-lease.service');
    probe.mockReturnValue('pending');
    autoCloseSockets = false;
    const controller = new AbortController();
    let settled = false;

    const result = probeWsUpgrade('wss://connecting', 60_000, controller.signal).then((value) => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    controller.abort();
    await Promise.resolve();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.terminated).toBe(1);
    expect(settled).toBe(false);
    sockets[0]?.emit('error');
    expect(settled).toBe(false);
    sockets[0]?.emit('close');
    await expect(result).resolves.toBe(false);
  });

  it('retains read admission after deadline until the owned socket closes', async () => {
    vi.useFakeTimers();
    const { probeWsUpgrade } = await import('./gateway-lease.service');
    const { reliabilityReadAdmissionSnapshot, withReliabilityReadAdmission } =
      await import('./reliability-read-admission');
    probe.mockReturnValue('pending');
    autoCloseSockets = false;

    const read = withReliabilityReadAdmission(
      'actor/gateway',
      (signal) => probeWsUpgrade('wss://connecting', 60_000, signal),
      10,
    );
    const timedOut = expect(read).rejects.toMatchObject({
      status: 504,
      code: 'reliability_read_timeout',
    });
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10);
    await timedOut;

    expect(sockets[0]?.terminated).toBe(1);
    expect(reliabilityReadAdmissionSnapshot()).toEqual({ activeTotal: 1, activeKeys: 1 });
    await expect(
      withReliabilityReadAdmission('actor/gateway', async () => true),
    ).rejects.toMatchObject({ status: 503, code: 'reliability_read_busy' });

    sockets[0]?.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(reliabilityReadAdmissionSnapshot()).toEqual({ activeTotal: 0, activeKeys: 0 });
  });
});

describe('personal-agent target selection', () => {
  it('returns canonical identity and credentials from the same selected lease', async () => {
    candidates.mockResolvedValue([A, B]);
    results = [[{ gateway_id: B.gatewayId, live: true, healthy: true }]];
    const { resolveOrgChannelTarget } = await import('./gateway-lease.service');
    expect(await resolveOrgChannelTarget(ORG, 'prd')).toEqual({ ...B, channel: 'prd' });
    expect(candidates).toHaveBeenCalledExactlyOnceWith(ORG, 'prd');
  });
});

describe('explicit DEV gateway picks', () => {
  const unknown = '44444444-4444-4444-4444-444444444444';
  const foreign = '55555555-5555-5555-5555-555555555555';
  const production = '66666666-6666-6666-6666-666666666666';
  const otherOrg = '77777777-7777-7777-7777-777777777777';

  beforeEach(() => {
    candidates.mockImplementation(async (org: string, channel: string) => {
      if (org === otherOrg) return [{ ...A, gatewayId: foreign }];
      if (org !== ORG) return [];
      if (channel === 'prd') return [{ ...A, gatewayId: production }];
      return [A, B];
    });
  });

  it.each([
    ['unknown', unknown],
    ['foreign', foreign],
    ['malformed', 'not-an-id'],
    ['production', production],
  ])('refuses a %s pick without using the default lease', async (_label, pick) => {
    const { runWithBuildChannel } = await import('$server/gateway-channel');
    const { resolveChannelEndpoint, resolveOrgChannelCredentials, resolveOrgChannelTarget } =
      await import('./gateway-lease.service');
    await runWithBuildChannel(
      'dev',
      async () => {
        await expect(resolveChannelEndpoint(ORG, 'dev')).resolves.toBeNull();
        await expect(resolveOrgChannelCredentials(ORG, 'dev')).resolves.toBeNull();
        await expect(resolveOrgChannelTarget(ORG, 'dev')).resolves.toBeNull();
      },
      pick,
      () => ({ orgId: ORG, isAdmin: true }),
    );
    expect(candidates.mock.calls).toEqual([
      [ORG, 'dev'],
      [ORG, 'dev'],
      [ORG, 'dev'],
    ]);
    expect(sqlLog).toHaveLength(0);
  });

  it('shares each selected target and keeps it when revalidating', async () => {
    const { runWithBuildChannel } = await import('$server/gateway-channel');
    const { resolveChannelEndpoint, resolveOrgChannelTarget, revalidateChannelLease } =
      await import('./gateway-lease.service');
    for (const row of [A, B]) {
      await runWithBuildChannel(
        'dev',
        async () => {
          await expect(resolveChannelEndpoint(ORG, 'dev')).resolves.toMatchObject({
            serverId: row.serverId,
          });
          await expect(resolveOrgChannelTarget(ORG, 'dev')).resolves.toMatchObject({
            url: row.url,
          });
          await expect(revalidateChannelLease(ORG, 'dev')).resolves.toMatchObject({
            serverId: row.serverId,
          });
        },
        row.gatewayId,
        () => ({ orgId: ORG, isAdmin: true }),
      );
    }
    expect(probe).not.toHaveBeenCalled();
    expect(sqlLog).toHaveLength(0);
  });

  it('ignores a member pick and leaves both member and background resolution on the oldest row', async () => {
    const { runWithBuildChannel } = await import('$server/gateway-channel');
    const { resolveOrgChannelTarget } = await import('./gateway-lease.service');
    const load = () => resolveOrgChannelTarget(ORG, 'dev');
    results = [[{ gateway_id: B.gatewayId, live: true }]];
    await expect(
      runWithBuildChannel('dev', load, B.gatewayId, () => ({ orgId: ORG, isAdmin: false })),
    ).resolves.toMatchObject({ gatewayId: A.gatewayId });
    await expect(load()).resolves.toMatchObject({ gatewayId: A.gatewayId });
    expect(sqlLog).toHaveLength(0);
  });

  it('rejects a stale pick once the selected server is removed', async () => {
    const { runWithBuildChannel } = await import('$server/gateway-channel');
    const { resolveChannelEndpoint } = await import('./gateway-lease.service');
    const load = () =>
      runWithBuildChannel(
        'dev',
        () => resolveChannelEndpoint(ORG, 'dev'),
        B.gatewayId,
        () => ({ orgId: ORG, isAdmin: true }),
      );
    await expect(load()).resolves.toMatchObject({ serverId: B.serverId });
    candidates.mockResolvedValue([A]);
    await expect(load()).resolves.toBeNull();
  });
});
