import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const listEnabledSources = vi.fn();
const enqueueJob = vi.fn();
const getJobById = vi.fn();
const advanceJob = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {});
const reconcileParties = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {});
const gatewayCall = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => ({}));

const testEnv = vi.hoisted(() => ({ CRON_SECRET: 'sekret' }) as Record<string, string | undefined>);

vi.mock('$server/services/finance-sync-jobs.service', () => ({
  listEnabledSources: (...a: unknown[]) => listEnabledSources(...a),
  enqueueJob: (...a: unknown[]) => enqueueJob(...a),
  getJobById: (...a: unknown[]) => getJobById(...a),
}));
vi.mock('$server/services/finance-availability', () => ({ isSusiiEnabled: async () => true }));
vi.mock('$server/services/finance-sync.service', () => ({
  advanceJob: (...a: unknown[]) => advanceJob(...a),
}));
vi.mock('$server/services/party.service', () => ({
  reconcileParties: (...a: unknown[]) => reconcileParties(...a),
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => ({}) }));
vi.mock('$lib/server/gateway-rpc', () => ({ gatewayCall: (...a: unknown[]) => gatewayCall(...a) }));
vi.mock('$env/dynamic/private', () => ({ env: testEnv }));

import { GET } from './+server';

function req() {
  return {
    request: new Request('http://x/api/finances/sync/daily', {
      headers: { authorization: 'Bearer sekret' },
    }),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(testEnv)) if (k !== 'CRON_SECRET') delete testEnv[k];
  listEnabledSources.mockResolvedValue([{ orgId: 'org1', provider: 'susii' }]);
  enqueueJob.mockResolvedValue({ id: 'job1' });
  advanceJob.mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('GET /api/finances/sync/daily — factory monitor webhook', () => {
  it('does not call fetch when a job fails and the webhook env is unset', async () => {
    getJobById.mockResolvedValue({ status: 'failed', error: 'susii login failed: 400' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await GET(req());
    expect(await res.json()).toEqual({ started: 0, failed: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('POSTs {source,title,fingerprint,url,detail} to the configured webhook on failure', async () => {
    testEnv.FINANCE_ALERT_WEBHOOK_URL = 'https://factory.minion-ai.org/hooks/monitor';
    testEnv.FINANCE_ALERT_WEBHOOK_TOKEN = 'hook-token';
    getJobById.mockResolvedValue({ status: 'failed', error: 'susii login failed: 400' });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));

    await GET(req());

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://factory.minion-ai.org/hooks/monitor');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer hook-token');
    expect(JSON.parse(init?.body as string)).toEqual({
      source: 'finance-sync',
      title: 'Finance sync failed — org org1, provider susii',
      fingerprint: 'finance-sync:org1:susii',
      url: 'https://hub.minion-ai.org/finances/settings',
      detail: 'susii login failed: 400',
    });
  });

  it('bounds the webhook POST with an AbortSignal so a non-settling monitor cannot hang the cron', async () => {
    testEnv.FINANCE_ALERT_WEBHOOK_URL = 'https://factory.minion-ai.org/hooks/monitor';
    testEnv.FINANCE_ALERT_WEBHOOK_TOKEN = 'hook-token';
    getJobById.mockResolvedValue({ status: 'failed', error: 'susii login failed: 400' });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));

    const res = await GET(req());

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // The rejection must be swallowed here, not surfaced to the caller — that's
    // what keeps a dead monitor endpoint from stalling the per-org sync loop.
    expect(await res.json()).toEqual({ started: 0, failed: 1 });
  });

  it('still calls channels.send when FINANCE_ALERT_TO/CHANNEL are set, independent of the webhook', async () => {
    testEnv.FINANCE_ALERT_TO = '#finance';
    testEnv.FINANCE_ALERT_CHANNEL = 'slack';
    getJobById.mockResolvedValue({ status: 'failed', error: 'boom' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await GET(req());

    expect(gatewayCall).toHaveBeenCalledWith(
      'channels.send',
      expect.objectContaining({ channel: 'slack', to: '#finance' }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not alert when the job succeeds', async () => {
    getJobById.mockResolvedValue({ status: 'succeeded' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await GET(req());
    expect(await res.json()).toEqual({ started: 1, failed: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(gatewayCall).not.toHaveBeenCalled();
  });
});

it('queues every source and completes the unaffected SUNAT import before a hanging Susii pull', async () => {
  listEnabledSources.mockResolvedValue([
    { orgId: 'susii-organization', provider: 'susii' },
    { orgId: 'sunat-organization', provider: 'sunat-sire' },
  ]);
  enqueueJob.mockImplementation(async (ctx, provider) => ({ id: `${ctx.tenantId}:${provider}` }));
  getJobById.mockResolvedValue({ status: 'succeeded' });
  let releaseSusii!: () => void;
  const hanging = new Promise<void>((resolve) => {
    releaseSusii = resolve;
  });
  let reachedSusii!: () => void;
  const startedSusii = new Promise<void>((resolve) => {
    reachedSusii = resolve;
  });
  advanceJob.mockImplementation(async (_ctx, jobId) => {
    if (jobId === 'susii-organization:susii') {
      reachedSusii();
      await hanging;
    }
  });

  const run = GET(req());
  try {
    await startedSusii;
    expect(enqueueJob).toHaveBeenCalledTimes(2);
    expect(getJobById).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'sunat-organization' }),
      'sunat-organization:sunat-sire',
    );
    expect(advanceJob.mock.invocationCallOrder[0]).toBeGreaterThan(
      enqueueJob.mock.invocationCallOrder[1]!,
    );
  } finally {
    releaseSusii();
    await run;
  }
});

it('alerts for a failed SUNAT import before a hanging Susii pull and defers queue failures', async () => {
  testEnv.FINANCE_ALERT_TO = '#finance';
  testEnv.FINANCE_ALERT_CHANNEL = 'fixture';
  listEnabledSources.mockResolvedValue([
    { orgId: 'queue-failure', provider: 'susii' },
    { orgId: 'sunat-first', provider: 'sunat-sire' },
    { orgId: 'susii-last', provider: 'susii' },
  ]);
  enqueueJob
    .mockRejectedValueOnce(new Error('fixture queue failure'))
    .mockResolvedValueOnce({ id: 'sunat-job' })
    .mockResolvedValueOnce({ id: 'susii-job' });
  getJobById
    .mockResolvedValueOnce({ status: 'failed', error: 'fixture SUNAT failure' })
    .mockResolvedValueOnce({ status: 'succeeded' });
  let releaseSusii!: () => void;
  const hanging = new Promise<void>((resolve) => {
    releaseSusii = resolve;
  });
  let reachedSusii!: () => void;
  const startedSusii = new Promise<void>((resolve) => {
    reachedSusii = resolve;
  });
  advanceJob.mockImplementation(async (_ctx, jobId) => {
    if (jobId === 'susii-job') {
      reachedSusii();
      await hanging;
    }
  });

  const run = GET(req());
  try {
    await startedSusii;
    expect(gatewayCall).toHaveBeenCalledExactlyOnceWith(
      'channels.send',
      expect.objectContaining({ text: expect.stringContaining('fixture SUNAT failure') }),
    );
  } finally {
    releaseSusii();
    await run;
  }
  expect(await (await run).json()).toEqual({ started: 1, failed: 2 });
  expect(gatewayCall).toHaveBeenNthCalledWith(
    2,
    'channels.send',
    expect.objectContaining({ text: expect.stringContaining('fixture queue failure') }),
  );
});
