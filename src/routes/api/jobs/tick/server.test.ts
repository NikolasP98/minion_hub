import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  runTick: vi.fn(),
  inbox: vi.fn(),
  followUps: vi.fn(),
  reap: vi.fn(),
  bookingLifecycle: vi.fn(),
}));
const env = vi.hoisted(() => ({ CRON_SECRET: 's3cret' }) as Record<string, string | undefined>);
vi.mock('$env/dynamic/private', () => ({ env }));
vi.mock('$server/services/bg-runtime', () => ({ runTick: h.runTick }));
vi.mock('$server/services/inbox/evaluate', () => ({ evaluateInboxRules: h.inbox }));
vi.mock('$server/services/doors-followup.service', () => ({ runDoorFollowUps: h.followUps }));
vi.mock('$server/services/stale-sends.service', () => ({ reapStaleSends: h.reap }));
vi.mock('$server/services/booking-lifecycle-clock.service', () => ({
  runBookingLifecycleClock: h.bookingLifecycle,
}));
vi.mock('$server/services/groupchat.service', () => ({}));
vi.mock('$server/services/brains.service', () => ({}));
vi.mock('$server/services/brain-corpus-jobs.service', () => ({}));
vi.mock('$server/services/brain-business-corpus-jobs.service', () => ({}));
vi.mock('$server/services/finance-statements.service', () => ({}));
vi.mock('$server/services/stock-work-jobs.service', () => ({}));

import { GET } from './+server';

const call = (qs = '') =>
  GET({
    request: new Request(`http://hub.test/api/jobs/tick${qs}`, {
      headers: { authorization: 'Bearer s3cret' },
    }),
  } as never) as Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  h.runTick.mockResolvedValue({ advanced: 0 });
  h.inbox.mockResolvedValue([]);
  h.followUps.mockResolvedValue({ orgs: 1, sent: 1, failed: 0, skipped: 0, held: 0, errors: 0 });
  h.reap.mockResolvedValue({ reminders: 1, followups: 0, emissions: 2 });
  h.bookingLifecycle.mockResolvedValue([]);
});

describe('GET /api/jobs/tick — appointment lifecycle clock', () => {
  it('dispatches the clock but leaves the response unchanged when disabled', async () => {
    const body = await (await call()).json();
    expect(h.bookingLifecycle).toHaveBeenCalledTimes(1);
    expect(body).not.toHaveProperty('bookingLifecycle');
  });

  it('reports enabled clock results to the tick caller', async () => {
    h.bookingLifecycle.mockResolvedValue([{ orgId: 'fixture', changed: 2 }]);
    const body = await (await call()).json();
    expect(body.bookingLifecycle).toEqual([{ orgId: 'fixture', changed: 2 }]);
  });
});

describe('GET /api/jobs/tick — door follow-ups (spec 041 S4)', () => {
  it('runs the follow-up sweep without ?jobs=1 and reports it', async () => {
    const body = await (await call()).json();
    expect(h.runTick).not.toHaveBeenCalled();
    expect(h.followUps).toHaveBeenCalledTimes(1);
    expect(body.followUps.sent).toBe(1);
  });

  it('a throwing sweep is isolated: the tick still answers, inbox result intact', async () => {
    h.followUps.mockRejectedValue(new Error('boom +51900000041'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.followUps).toEqual({ error: 'door_follow_ups_failed' });
    expect(body.inbox).toEqual([]);
    expect(JSON.stringify(err.mock.calls)).not.toContain('+51900000041');
    err.mockRestore();
  });
});

describe('GET /api/jobs/tick — stale sends (spec 118 slice 2)', () => {
  it('reaps stale sends on every tick, without ?jobs=1, and reports the counts', async () => {
    const body = await (await call()).json();
    expect(h.reap).toHaveBeenCalledTimes(1);
    expect(body.staleSends).toEqual({ reminders: 1, followups: 0, emissions: 2 });
  });

  it('a throwing sweep is isolated from the other jobs', async () => {
    h.reap.mockRejectedValue(new Error('boom'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.staleSends).toEqual({ error: 'stale_sends_failed' });
    expect(body.inbox).toEqual([]);
    expect(body.followUps.sent).toBe(1);
    err.mockRestore();
  });
});

describe('GET /api/jobs/tick — heartbeat (review finding 7)', () => {
  const url = 'https://heartbeat.invalid/ping/abc';
  const fetchMock = vi.fn();

  beforeEach(() => {
    env.JOBS_TICK_HEARTBEAT_URL = url;
    fetchMock.mockReset().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    delete env.JOBS_TICK_HEARTBEAT_URL;
    vi.unstubAllGlobals();
  });

  it('pings once after a tick where nothing failed', async () => {
    const res = await call('?jobs=1');
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(url);
  });

  it('does not ping when a sweep failed', async () => {
    h.reap.mockRejectedValue(new Error('boom'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await call()).status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    err.mockRestore();
  });

  const org = (orgId: string, rest = {}) => ({
    orgId,
    ok: true,
    upserted: 0,
    resolved: 0,
    ...rest,
  });
  const brokenRule = { ok: false, failedRules: ['client.birthday'] };
  const sweep = { orgs: 2, sent: 0, failed: 0, skipped: 0, held: 0, errors: 0 };

  it.each([
    [
      'one rule failed in one org',
      () => h.inbox.mockResolvedValue([org('a', brokenRule), org('b')]),
    ],
    ['one rule failed in the only org', () => h.inbox.mockResolvedValue([org('a', brokenRule)])],
    [
      'one of two orgs failed',
      () => h.inbox.mockResolvedValue([org('a', { error: 'x' }), org('b')]),
    ],
    [
      'one of two follow-up orgs failed',
      () => h.followUps.mockResolvedValue({ ...sweep, errors: 1 }),
    ],
  ])('still pings when %s, and keeps it in the answer', async (_name, arrange) => {
    arrange();
    const body = await (await call()).json();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(body)).toMatch(
      /"failedRules":\["client.birthday"\]|"error":"x"|"errors":1/,
    );
  });

  it.each([
    [
      'inbox',
      () => h.inbox.mockResolvedValue([org('a', { error: 'x' }), org('b', { error: 'x' })]),
    ],
    ['followUps', () => h.followUps.mockResolvedValue({ ...sweep, errors: 2 })],
    ['bookingLifecycle', () => h.bookingLifecycle.mockResolvedValue([{ orgId: 'a', error: 'x' }])],
  ])('does not ping when every org failed in %s, and logs the lane', async (lane, arrange) => {
    arrange();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = await (await call()).json();
    expect(body.staleSends.reminders).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[jobs/tick] heartbeat withheld, failed:', lane);
    log.mockRestore();
  });

  it('does not ping, and does not fail, when the variable is unset', async () => {
    delete env.JOBS_TICK_HEARTBEAT_URL;
    expect((await call()).status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['rejects', () => fetchMock.mockRejectedValue(new TypeError('fetch failed'))],
    ['answers 500', () => fetchMock.mockResolvedValue(new Response('no', { status: 500 }))],
  ])('a ping that %s still returns 200 with the same body', async (_name, arrange) => {
    const clean = await (await call()).json();
    arrange();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(clean);
    expect(JSON.stringify(err.mock.calls)).not.toContain('abc');
    err.mockRestore();
  });
});
