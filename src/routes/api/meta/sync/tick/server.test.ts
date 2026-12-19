import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findDueJobs: vi.fn(),
  listConnectedOrgIds: vi.fn(),
  getLatestSucceededJob: vi.fn(),
  metaSyncEligibility: vi.fn(),
  runJob: vi.fn(),
}));
vi.mock('$env/dynamic/private', () => ({ env: { CRON_SECRET: 'test-secret' } }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: vi.fn() }));
vi.mock('$server/services/meta/meta-sync-jobs.service', () => ({
  enqueueJob: vi.fn(),
  findDueJobs: h.findDueJobs,
  getLatestSucceededJob: h.getLatestSucceededJob,
  pruneTerminalTailJobs: async () => 0,
}));
vi.mock('$server/services/meta/meta-sync.service', () => ({
  defaultSinceDate: () => '2026-09-06',
  enqueueEligibleMetaSync: async () => null,
  listConnectedOrgIds: h.listConnectedOrgIds,
  metaSyncEligibility: h.metaSyncEligibility,
  runJob: h.runJob,
}));

import { POST } from './+server';

const tail = { jobId: 'tail-job', orgId: 'shop', kind: 'messages_tail' };
const ads = { jobId: 'ads-job', orgId: 'shop', kind: 'ads' };
const call = () =>
  POST({
    request: new Request('http://hub.test/api/meta/sync/tick', {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret' },
    }),
  } as Parameters<typeof POST>[0]);

beforeEach(() => {
  vi.resetAllMocks();
  h.listConnectedOrgIds.mockResolvedValue(['shop']);
  h.metaSyncEligibility.mockResolvedValue(null);
  h.findDueJobs.mockResolvedValue([tail, ads]);
  h.runJob.mockResolvedValueOnce('succeeded').mockResolvedValue('advanced');
  h.getLatestSucceededJob.mockImplementation(async (_ctx, kind) => ({
    finishedAt: new Date(Date.now() - (kind === 'ads' ? 25 : 1) * 60 * 60_000),
  }));
});

describe('POST /api/meta/sync/tick', () => {
  it('uses one database cutoff for all claims in the scoped tail sweep', async () => {
    const sweepStartedAt = new Date();
    h.findDueJobs.mockResolvedValue([{ ...tail, sweepStartedAt }]);
    h.metaSyncEligibility.mockResolvedValue([{ kind: tail.kind, key: 'page' }]);
    h.runJob.mockReset().mockResolvedValue('advanced');

    expect((await call()).status).toBe(200);
    expect(h.runJob.mock.calls.map(([, id, , cutoff]) => [id, cutoff])).toEqual(
      Array.from({ length: 4 }, () => [tail.jobId, sweepStartedAt]),
    );
  });

  it('returns 200 for a committed ads slice while keeping completion staleness in the body', async () => {
    const response = await call();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enqueued: 2,
      claimed: 2,
      pruned: 0,
      results: [
        { ...tail, ok: true, outcome: 'succeeded' },
        { ...ads, ok: true, outcome: 'advanced' },
      ],
      stale: ['shop:ads'],
    });
  });

  it.each(['retrying', 'skipped'])(
    'keeps the stale alert when ads was %s rather than advanced',
    async (status) => {
      h.runJob.mockResolvedValue(status);
      const response = await call();

      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        results: [
          { ...tail, ok: true },
          { ...ads, ok: false, outcome: status },
        ],
        stale: ['shop:ads'],
      });
    },
  );

  it('does not let the same kind in another org suppress the stale alert', async () => {
    h.findDueJobs.mockResolvedValue([tail, { ...ads, orgId: 'another-shop' }]);

    expect((await call()).status).toBe(503);
  });

  it('drops completion staleness only after the post-slice lookup finds a fresh success', async () => {
    h.runJob.mockResolvedValue('succeeded');
    let adsLookups = 0;
    h.getLatestSucceededJob.mockImplementation(async (_ctx, kind) => ({
      finishedAt: new Date(
        Date.now() - (kind === 'ads' && adsLookups++ === 0 ? 25 : 1) * 3_600_000,
      ),
    }));
    const response = await call();

    expect(response.status).toBe(200);
    expect(adsLookups).toBe(2);
    expect(await response.json()).toMatchObject({ stale: [] });
  });

  it.each([
    { name: 'same org and kind', completed: 'shop:ads', status: 200, stale: [] },
    { name: 'no completion', completed: null, status: 503, stale: ['shop:ads'] },
    {
      name: 'the same kind in another org',
      completed: 'another-shop:ads',
      status: 503,
      stale: ['shop:ads'],
    },
    {
      name: 'another kind in the same org',
      completed: 'shop:posts',
      status: 503,
      stale: ['shop:ads'],
    },
  ])(
    'uses end-of-tick freshness after a lost claim: $name',
    async ({ completed, status, stale }) => {
      h.listConnectedOrgIds.mockResolvedValue(['shop', 'another-shop']);
      const oldSuccess = new Date(Date.now() - 25 * 3_600_000);
      const recentSuccess = new Date(Date.now() - 3_600_000);
      const completions = new Map([['shop:ads', oldSuccess]]);
      if (completed) completions.set(completed, oldSuccess);
      h.getLatestSucceededJob.mockImplementation(async ({ tenantId }, kind) => ({
        finishedAt: completions.get(`${tenantId}:${kind}`) ?? recentSuccess,
      }));
      h.runJob
        .mockReset()
        .mockResolvedValueOnce('succeeded')
        .mockImplementationOnce(async () => {
          // Another invocation may finish while this invocation loses the Ads claim.
          if (completed) completions.set(completed, new Date());
          return 'skipped';
        });

      const response = await call();

      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({
        results: [
          { ...tail, ok: true, outcome: 'succeeded' },
          { ...ads, ok: false, outcome: 'skipped' },
        ],
        stale,
      });
      expect(
        h.getLatestSucceededJob.mock.calls.filter(
          ([{ tenantId }, kind]) => tenantId === 'shop' && kind === 'ads',
        ),
      ).toHaveLength(2);
    },
  );

  it('keeps the stale alert if no job was due', async () => {
    h.findDueJobs.mockResolvedValue([]);

    expect((await call()).status).toBe(503);
  });

  it('returns 500 when all attempted slices fail, even if runJob did not throw', async () => {
    h.runJob.mockReset().mockResolvedValue('failed');
    const response = await call();

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      results: [
        { ...tail, ok: false, outcome: 'failed' },
        { ...ads, ok: false, outcome: 'failed' },
      ],
      stale: ['shop:ads'],
    });
  });
});
