import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  available: vi.fn(),
  auth: vi.fn(),
  source: vi.fn(),
  save: vi.fn(),
  probe: vi.fn(),
  enqueue: vi.fn(),
  cancel: vi.fn(),
  job: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: (locals: { tenantId: string }) => ({ tenantId: locals.tenantId }),
}));
vi.mock('$server/auth/authorize', () => ({ requireAdmin: vi.fn() }));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: mocks.auth }));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/finance-availability', () => ({
  async requireFinanceProvider(ctx: unknown, provider: string) {
    if (provider === 'susii' && !(await mocks.available(ctx))) throw { status: 404 };
  },
}));
vi.mock('$server/services/finance.service', () => ({
  getSource: mocks.source,
  sourceHasCredentials: () => true,
  upsertSource: mocks.save,
  setSourceProbe: mocks.probe,
}));
vi.mock('$server/services/finance-secrets', () => ({
  encryptCreds: () => ({ ciphertext: 'synthetic', iv: 'synthetic' }),
  decryptCreds: () => ({ username: 'fixture', password: 'fixture' }),
}));
vi.mock('$server/services/finance-sync-jobs.service', () => ({
  enqueueJob: mocks.enqueue,
  requestCancel: mocks.cancel,
  getJobById: mocks.job,
  getActiveJob: mocks.job,
  getLatestJob: mocks.job,
}));
vi.mock('$server/services/finance-sync.service', () => ({ advanceJob: async () => {} }));

import { GET as readSource, PUT as saveSource } from './sources/+server';
import { POST as probeSource } from './sources/probe/+server';
import { POST as startJob } from './sync/+server';
import { POST as stopJob } from './sync/cancel/+server';
import { GET as readJob } from './sync/status/+server';

const jobId = 'f7871b9d-8462-4942-8419-b575cb592e9c';
const event = (path: string, method: string, body?: object, tenantId = 'sunat-organization') => {
  const url = new URL(path, 'http://localhost');
  return {
    locals: { tenantId },
    url,
    request: new Request(url, {
      method,
      ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
  } as never;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockReset().mockResolvedValue(undefined);
  mocks.available.mockImplementation(async (ctx) => ctx.tenantId === 'susii-organization');
  mocks.source.mockResolvedValue({
    enabled: true,
    config: { businessId: 12 },
    secretRefs: { ciphertext: 'synthetic', iv: 'synthetic' },
  });
  mocks.job.mockResolvedValue({ id: jobId, provider: 'susii', status: 'running' });
  mocks.enqueue.mockResolvedValue({ id: jobId, status: 'queued' });
});

describe('Susii is withdrawn for the organization that only uses SUNAT', () => {
  it.each([
    ['source', readSource, '/sources?provider=susii', 'GET'],
    ['save', saveSource, '/sources', 'PUT', { provider: 'susii', config: { businessId: 12 } }],
    ['probe', probeSource, '/sources/probe', 'POST', { provider: 'susii' }],
    ['start', startJob, '/sync', 'POST', { provider: 'susii' }],
    ['stop', stopJob, '/sync/cancel', 'POST', { provider: 'susii' }],
    ['status', readJob, '/sync/status?provider=susii', 'GET'],
  ] as const)(
    'refuses a stale tab calling %s before any source or job access',
    async (_, run, path, method, body = undefined) => {
      await expect(run(event(`/api/finances${path}`, method, body))).rejects.toMatchObject({
        status: 404,
      });
      for (const operation of [
        mocks.source,
        mocks.save,
        mocks.probe,
        mocks.enqueue,
        mocks.cancel,
        mocks.job,
      ])
        expect(operation).not.toHaveBeenCalled();
    },
  );

  it('cannot read a Susii job off by omitting the provider', async () => {
    await expect(
      readJob(event(`/api/finances/sync/status?jobId=${jobId}`, 'GET')),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses SUNAT status before looking up a job when the member lacks finance view', async () => {
    mocks.auth.mockRejectedValueOnce({ status: 403 });
    mocks.job.mockResolvedValue({ id: jobId, provider: 'sunat-sire', status: 'succeeded' });
    await expect(
      readJob(event('/api/finances/sync/status?provider=sunat-sire', 'GET')),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.job).not.toHaveBeenCalled();
  });

  it('still returns SUNAT status with finance view and the source for the same organization', async () => {
    mocks.job.mockResolvedValue({ id: jobId, provider: 'sunat-sire', status: 'succeeded' });
    const job = await readJob(event('/api/finances/sync/status?provider=sunat-sire', 'GET'));
    expect(mocks.auth).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: 'sunat-organization' }),
      'finance',
      'view',
    );
    const source = await readSource(event('/api/finances/sources?provider=sunat-sire', 'GET'));
    expect(await job.json()).toMatchObject({ jobId, status: 'succeeded' });
    expect(await source.json()).toMatchObject({ source: { enabled: true, hasCredentials: true } });
  });

  it('shows that a Susii connection exists without sending its stored login', async () => {
    const response = await readSource(
      event('/api/finances/sources?provider=susii', 'GET', undefined, 'susii-organization'),
    );
    const payload = await response.json();
    expect(payload.source.hasCredentials).toBe(true);
    expect(payload.source).not.toHaveProperty('secretRefs');
  });
});

it.each([
  ['start', startJob, '/sync'],
  ['stop', stopJob, '/sync/cancel'],
] as const)('refuses %s for a viewer without finance edit', async (_, run, path) => {
  mocks.auth.mockRejectedValueOnce({ status: 403 });
  await expect(
    run(event(`/api/finances${path}`, 'POST', { provider: 'susii' }, 'susii-organization')),
  ).rejects.toMatchObject({ status: 403 });
  expect(mocks.auth).toHaveBeenCalledWith(
    expect.objectContaining({ tenantId: 'susii-organization' }),
    'finance',
    'edit',
  );
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();
});
