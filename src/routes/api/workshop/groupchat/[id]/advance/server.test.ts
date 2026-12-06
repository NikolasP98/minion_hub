import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  jobs: vi.fn(),
  advance: vi.fn(),
  membership: vi.fn(),
}));

vi.mock('$server/services/entitlements.service', () => ({ requireFeature: vi.fn() }));
vi.mock('$server/services/groupchat.service', () => ({ getGroupchatRunRecord: mocks.run }));
vi.mock('$server/services/bg-runtime', () => ({ advanceJob: mocks.advance }));
vi.mock('$server/services/canonical-directory.service', async (original) => ({
  ...(await original<typeof import('$server/services/canonical-directory.service')>()),
  loadCanonicalMembershipRole: mocks.membership,
}));
vi.mock('$server/services/personal-agent.service', () => ({ getBoundPersonalAssistant: vi.fn() }));
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: mocks.jobs }) }) }),
  }),
}));

import { POST } from './+server';

const event = {
  locals: {
    tenantCtx: { tenantId: 'org-a' },
    user: { id: 'me', supabaseId: 'me', role: 'user' },
  },
  params: { id: 'run-a' },
} as Parameters<typeof POST>[0];

describe('advance stored group chat', () => {
  beforeEach(() => vi.resetAllMocks());

  it('does not let a same-org admin advance another user’s run', async () => {
    mocks.membership.mockResolvedValue('admin');
    mocks.run.mockResolvedValue({ userId: 'other' });
    await expect(POST(event)).rejects.toMatchObject({ status: 403 });
    expect(mocks.jobs).not.toHaveBeenCalled();
    expect(mocks.advance).not.toHaveBeenCalled();
  });

  it('advances a run created by the caller', async () => {
    mocks.membership.mockResolvedValue('member');
    mocks.run.mockResolvedValue({ userId: 'me' });
    mocks.jobs.mockResolvedValue([{ id: 'job-a' }]);
    expect(await (await POST(event)).json()).toEqual({ advanced: true });
    expect(mocks.run).toHaveBeenCalledWith('org-a', 'run-a');
    expect(mocks.advance).toHaveBeenCalledWith('job-a', 20_000);
  });
});
