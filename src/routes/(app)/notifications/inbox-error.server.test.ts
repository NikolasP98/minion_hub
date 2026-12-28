import { expect, it, vi } from 'vitest';

vi.mock('$server/auth/authorize', () => ({ requireAuth: () => ({ id: 'user-1' }) }));
vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: async () => ({}),
  requireDataset: async () => ({}),
  isDenied: () => false,
}));
vi.mock('$server/services/rbac.service', () => ({ hasOrgCapability: async () => true }));
vi.mock('$server/services/join/requests.service', () => ({
  listPendingRequests: async () => [
    { id: 'join-1', email: 'a@example.invalid', message: null, created_at: '2026-01-01T00:00:00Z' },
  ],
}));
vi.mock('$server/services/pulse.service', () => ({ listPending: async () => [{ id: 'pulse-1' }] }));
vi.mock('$server/services/inbox/inbox.service', () => ({
  listFeed: async () => Promise.reject(new Error('switch down')),
}));

import { load } from './+page.server';

it('a rejected switch read marks only the inbox as failed', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const data = await load({
    locals: { tenantCtx: { tenantId: 'org-1' } },
    parent: async () => ({ activeOrgKind: 'personal' }),
    depends: () => {},
  } as unknown as Parameters<typeof load>[0]);
  expect(data).toMatchObject({
    requests: [{ id: 'join-1' }],
    pulseProposals: [{ id: 'pulse-1' }],
    inboxItems: [],
    inboxFailed: true,
  });
  log.mockRestore();
});
