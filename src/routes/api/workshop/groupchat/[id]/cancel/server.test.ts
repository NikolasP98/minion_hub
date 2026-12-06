import { beforeEach, describe, expect, test, vi } from 'vitest';

// Spec 117 FR-010: a member stops only a group-chat run they created.
const mocks = vi.hoisted(() => ({
  getGroupchatRunRecord: vi.fn(),
  setRunStatus: vi.fn(),
  cancelJobsByRef: vi.fn(),
}));

vi.mock('$server/services/entitlements.service', () => ({ requireFeature: async () => {} }));
vi.mock('$server/services/bg-runtime', () => ({ cancelJobsByRef: mocks.cancelJobsByRef }));
vi.mock('$server/services/groupchat.service', () => ({
  getGroupchatRunRecord: mocks.getGroupchatRunRecord,
  setRunStatus: mocks.setRunStatus,
}));

vi.mock('$server/services/canonical-directory.service', async (original) => ({
  ...(await original<typeof import('$server/services/canonical-directory.service')>()),
  loadCanonicalMembershipRole: async (profileId: string, orgId: string) =>
    orgId === 'org-a' && profileId === 'org-a-admin' ? 'admin' : 'member',
}));
vi.mock('$server/services/personal-agent.service', () => ({ getBoundPersonalAssistant: vi.fn() }));

import { POST } from './+server';

const event = (user: object) =>
  ({ locals: { user, tenantCtx: { tenantId: 'org-a' } }, params: { id: 'r1' } }) as never;

beforeEach(() => vi.clearAllMocks());

describe('POST /api/workshop/groupchat/[id]/cancel', () => {
  test('a member is refused a run someone else created and nothing is cancelled', async () => {
    mocks.getGroupchatRunRecord.mockResolvedValue({ id: 'r1', userId: 'u-2' });
    await expect(POST(event({ id: 'u-1', role: 'user', supabaseId: 'u-1' }))).rejects.toMatchObject(
      { status: 403 },
    );
    expect(mocks.cancelJobsByRef).not.toHaveBeenCalled();
    expect(mocks.setRunStatus).not.toHaveBeenCalled();
  });

  test('a member stops their own run', async () => {
    mocks.getGroupchatRunRecord.mockResolvedValue({ id: 'r1', userId: 'u-1' });
    expect((await POST(event({ id: 'u-1', role: 'user', supabaseId: 'u-1' }))).status).toBe(200);
    expect(mocks.setRunStatus).toHaveBeenCalledWith('r1', 'cancelled');
  });
});
