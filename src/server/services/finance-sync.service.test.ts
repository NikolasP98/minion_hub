import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cached, keys, configureCache, MemoryBackend } from '@minion-stack/cache';

// Mock the collaborating services so advanceJob's control flow is isolated.
const claimJob = vi.fn<() => Promise<boolean>>();
const getJobById = vi.fn();
type Step = {
  error?: string;
  counted?: number;
  page?: { invoices: unknown[]; cursor: string | null };
};
const committed = (_ctx: unknown, job: object, step: Step) => ({
  ...job,
  ...('counted' in step ? { total: step.counted } : {}),
  status: step.error ? 'failed' : 'counted' in step || step.page?.cursor ? 'running' : 'succeeded',
});
const commitSyncStep = vi.fn(async (...a: Parameters<typeof committed>): Promise<unknown> =>
  committed(...a),
);
const steps = () => commitSyncStep.mock.calls.map(([, , step]) => step);
vi.mock('./finance-sync-jobs.service', () => ({
  STALE_MS: 90_000,
  claimJobForAdvance: async () => ((await claimJob()) ? getJobById() : null),
  getJobById: (...a: unknown[]) => getJobById(),
  commitSyncStep: (...a: Parameters<typeof committed>) => commitSyncStep(...a),
  enqueueJob: vi.fn(),
}));

const getSource = vi.fn();
const loadProductMap = vi.fn(async () => new Map());
const bustFinanceCache = vi.fn(async () => {});
vi.mock('./finance.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./finance.service')>();
  return {
    financeCacheTags: actual.financeCacheTags,
    getSource: (...a: unknown[]) => getSource(),
    loadProductMap: (...a: unknown[]) => loadProductMap(),
    bustFinanceCache: async (...a: Parameters<typeof actual.bustFinanceCache>) => {
      await bustFinanceCache();
      return actual.bustFinanceCache(...a);
    },
  };
});

vi.mock('./finance-availability', () => ({ isSusiiEnabled: async () => true }));
vi.mock('./finance-secrets', () => ({ decryptCreds: () => ({ username: 'u', password: 'p' }) }));

// A fake connector registered for provider 'fake'.
const pages: Array<{ invoices: unknown[]; cursor: string | null }> = [];
/** Captures the args advanceJob computes, so `since` can be asserted. */
const pullArgs: Array<{ since?: string; cursor?: string | null }> = [];
vi.mock('$server/finance/connector', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    getConnector: () => ({
      provider: 'fake',
      async *pullPages(a: { since?: string; cursor?: string | null }) {
        pullArgs.push({ since: a?.since, cursor: a?.cursor ?? null });
        for (const p of pages) yield p;
      },
      async *pull() {},
      async count() {
        return 5;
      },
    }),
  };
});

import { financeCacheTags } from './finance.service';
import { advanceJob } from './finance-sync.service';

const ctx = { db: {} as never, tenantId: 'org-1' };
beforeEach(() => {
  configureCache({ backend: new MemoryBackend(), namespace: 'finance-sync-visibility' });
  vi.clearAllMocks();
  pages.length = 0;
  pullArgs.length = 0;
  claimJob.mockResolvedValue(true);
  getSource.mockResolvedValue({
    provider: 'fake',
    enabled: true,
    watermark: null,
    config: {},
    secretRefs: { ciphertext: 'c', iv: 'i' },
  });
});

describe('advanceJob', () => {
  it('drains all pages then marks succeeded and advances the watermark', async () => {
    getJobById.mockResolvedValue({
      id: 'j1',
      provider: 'fake',
      processed: 0,
      total: null,
      pageCursor: null,
      startedAt: new Date(),
    });
    pages.push({ invoices: [{}, {}], cursor: 'c1' }, { invoices: [{}], cursor: null });
    await advanceJob(ctx, 'j1', { budgetMs: Infinity });
    expect(steps()).toMatchObject([
      { counted: 5 },
      { page: pages[0], total: 5 },
      { page: pages[1], watermark: expect.any(String) },
    ]);
  });

  it('does nothing when the job cannot be claimed', async () => {
    claimJob.mockResolvedValue(false);
    await advanceJob(ctx, 'j1', { budgetMs: Infinity });
    expect(commitSyncStep).not.toHaveBeenCalled();
  });

  it('marks failed with "no credentials configured" when secretRefs is empty', async () => {
    getJobById.mockResolvedValue({
      id: 'j1',
      provider: 'fake',
      processed: 0,
      total: null,
      pageCursor: null,
      startedAt: new Date(),
    });
    getSource.mockResolvedValue({
      provider: 'fake',
      enabled: true,
      watermark: null,
      config: {},
      secretRefs: {},
    });
    await advanceJob(ctx, 'j1', { budgetMs: Infinity });
    expect(steps()).toEqual([{ error: 'no credentials configured' }]);
  });

  it.each([
    ['was cancelled', { status: 'cancelled' }],
    ['belongs to another worker', null],
  ])('pulls no further page once the job %s', async (_name, answer) => {
    getJobById.mockResolvedValue({
      id: 'j1',
      provider: 'fake',
      processed: 0,
      total: 2,
      pageCursor: null,
      startedAt: new Date(),
    });
    commitSyncStep.mockResolvedValueOnce(answer);
    pages.push({ invoices: [{}], cursor: 'c1' }, { invoices: [{}], cursor: null });
    await advanceJob(ctx, 'j1', { budgetMs: Infinity });
    expect(commitSyncStep).toHaveBeenCalledTimes(1);
  });

  it('budget-exhaustion: commits the first page and leaves the job running', async () => {
    getJobById.mockResolvedValue({
      id: 'j1',
      provider: 'fake',
      processed: 0,
      total: null,
      pageCursor: null,
      startedAt: new Date(),
    });
    pages.push({ invoices: [{}], cursor: 'c1' }, { invoices: [{}], cursor: 'c2' });
    // budgetMs: -1 → deadline = Date.now() - 1, guaranteed in the past so the deadline check fires after page 1
    await advanceJob(ctx, 'j1', { budgetMs: -1 });
    expect(steps()).toMatchObject([{ counted: 5 }, { page: { cursor: 'c1' } }]);
  });

  it('makes a committed page visible through the real cache even when the job yields', async () => {
    let committedCount = 0;
    const readSummary = () =>
      cached(
        keys.hub('finance-sync-test', { t: ctx.tenantId }),
        { ttl: 60_000, tags: financeCacheTags(ctx.tenantId) },
        async () => committedCount,
      );
    getJobById.mockResolvedValue({
      id: 'j1',
      provider: 'fake',
      processed: 0,
      total: 2,
      pageCursor: null,
      startedAt: new Date(),
    });
    pages.push({ invoices: [{}], cursor: 'next' }, { invoices: [{}], cursor: null });
    expect(await readSummary()).toBe(0);
    commitSyncStep.mockImplementationOnce(async (...a) => {
      committedCount = 1;
      return committed(...a);
    });
    await advanceJob(ctx, 'j1', { budgetMs: -1 });
    expect(committedCount).toBe(1);
    expect(await readSummary()).toBe(1);
    expect(commitSyncStep).toHaveBeenCalledTimes(1);
  });

  it('a page that cannot be saved ends the job as failed', async () => {
    getJobById.mockResolvedValue({
      id: 'j1',
      provider: 'fake',
      processed: 0,
      total: 5,
      pageCursor: null,
      startedAt: new Date(),
    });
    commitSyncStep.mockRejectedValueOnce(new Error('boom'));
    pages.push({ invoices: [{}, {}, {}, {}, {}], cursor: 'c1' });
    await advanceJob(ctx, 'j1', { budgetMs: Infinity });
    expect(bustFinanceCache).not.toHaveBeenCalled();
    expect(steps().at(-1)).toEqual({ error: 'boom' });
  });
});

// ── nightly window is a HARD ceiling ───────────────────────────────────────
// The daily cron must never drag in more than its window, however stale the
// watermark is; that is the whole point of calling it "bounded".
describe('advanceJob — recentWindowMs clamps the nightly sync', () => {
  const DAY = 86_400_000;
  const WEEK = 7 * DAY;

  it('clamps to the window when the watermark is OLDER than it', async () => {
    const stale = new Date(Date.now() - 60 * DAY).toISOString(); // 60 days behind
    getSource.mockResolvedValue({
      provider: 'fake',
      enabled: true,
      watermark: stale,
      config: {},
      secretRefs: { ciphertext: 'c', iv: 'i' },
    });
    getJobById.mockResolvedValue({
      id: 'j1',
      provider: 'fake',
      processed: 0,
      total: null,
      pageCursor: null,
      startedAt: new Date().toISOString(),
    });
    pages.push({ invoices: [], cursor: null });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await advanceJob(ctx, 'j1', { budgetMs: Infinity, recentWindowMs: WEEK });

    const since = Date.parse(pullArgs[0].since!);
    // ~7 days back, NOT 60.
    expect(Date.now() - since).toBeLessThan(WEEK + DAY);
    expect(Date.now() - since).toBeGreaterThan(WEEK - DAY);
    // The skipped range must be reported, never silently swallowed.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('clamping to'));
    warn.mockRestore();
  });

  it('uses the watermark when it is NEWER than the window — the cheap path', async () => {
    const fresh = new Date(Date.now() - 9 * 60 * 60 * 1000).toISOString(); // 9h
    getSource.mockResolvedValue({
      provider: 'fake',
      enabled: true,
      watermark: fresh,
      config: {},
      secretRefs: { ciphertext: 'c', iv: 'i' },
    });
    getJobById.mockResolvedValue({
      id: 'j2',
      provider: 'fake',
      processed: 0,
      total: null,
      pageCursor: null,
      startedAt: new Date().toISOString(),
    });
    pages.push({ invoices: [], cursor: null });

    await advanceJob(ctx, 'j2', { budgetMs: Infinity, recentWindowMs: WEEK });

    const since = Date.parse(pullArgs[0].since!);
    expect(Date.now() - since).toBeLessThan(DAY); // hours, not a week
  });

  it('leaves the MANUAL path (no window) sweeping from the watermark', async () => {
    const stale = new Date(Date.now() - 60 * DAY).toISOString();
    getSource.mockResolvedValue({
      provider: 'fake',
      enabled: true,
      watermark: stale,
      config: {},
      secretRefs: { ciphertext: 'c', iv: 'i' },
    });
    getJobById.mockResolvedValue({
      id: 'j3',
      provider: 'fake',
      processed: 0,
      total: null,
      pageCursor: null,
      startedAt: new Date().toISOString(),
    });
    pages.push({ invoices: [], cursor: null });

    await advanceJob(ctx, 'j3', { budgetMs: Infinity });

    expect(Date.now() - Date.parse(pullArgs[0].since!)).toBeGreaterThan(59 * DAY);
  });
});

const reconcileParties = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./party.service', () => ({ reconcileParties }));

describe('Susii worker', () => {
  function susiiJob(watermark: string | null, enabled = true) {
    getSource.mockResolvedValue({
      provider: 'susii',
      enabled,
      watermark,
      config: { businessId: 1 },
      secretRefs: { ciphertext: 'fixture', iv: 'fixture' },
    });
    getJobById.mockResolvedValue({
      id: 'susii-job',
      provider: 'susii',
      status: 'running',
      processed: 0,
      total: 1,
      pageCursor: null,
      startedAt: new Date(),
      heartbeatAt: new Date(),
    });
    pages.push({ invoices: [], cursor: null });
  }

  it.each([null, '2020-01-01T00:00:00.000Z'])(
    'uses the full Susii history or watermark during daily sync (%s)',
    async (watermark) => {
      susiiJob(watermark);
      await advanceJob(ctx, 'susii-job', { budgetMs: 1000, recentWindowMs: 7 * 86_400_000 });
      expect(pullArgs[0].since).toBe(watermark ? '2019-12-31T23:55:00.000Z' : undefined);
    },
  );

  it('links customers after successful manual or resumed completion', async () => {
    susiiJob(null);
    await advanceJob(ctx, 'susii-job', { budgetMs: 1000 });
    expect(reconcileParties).toHaveBeenCalledExactlyOnceWith(ctx);
  });

  it('continues to refuse an already disabled Susii source', async () => {
    susiiJob(null, false);
    await advanceJob(ctx, 'susii-job', { budgetMs: 1000 });
    expect(pullArgs).toHaveLength(0);
    expect(steps()).toEqual([{ error: 'source disabled or missing' }]);
    expect(reconcileParties).not.toHaveBeenCalled();
  });
});

it('logs only the type of an unexpected Susii failure', async () => {
  getJobById.mockResolvedValue({ id: 'j1', provider: 'susii', pageCursor: null, total: 2 });
  loadProductMap.mockRejectedValueOnce(new TypeError('fixture data that must remain private'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await advanceJob(ctx, 'j1', { budgetMs: Infinity });
    expect(log.mock.calls).toEqual([['[finance-sync] Susii import failed', { type: 'TypeError' }]]);
  } finally {
    log.mockRestore();
  }
});
