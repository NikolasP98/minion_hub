import { beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  hasOrgCapability: vi.fn(),
  requireDataset: vi.fn(),
  datasetCtx: vi.fn(),
  shellCtx: vi.fn(),
  listFeed: vi.fn(),
  listPendingRequests: vi.fn(),
  listPending: vi.fn(),
}));

vi.mock('$server/services/rbac.service', () => ({
  hasOrgCapability: boundary.hasOrgCapability,
}));
vi.mock('$server/auth/dataset-ctx', () => ({
  requireDataset: boundary.requireDataset,
  datasetCtx: boundary.datasetCtx,
  shellCtx: boundary.shellCtx,
  isDenied: (value: object) => 'denied' in value,
}));
vi.mock('$server/services/inbox/inbox.service', () => ({ listFeed: boundary.listFeed }));
vi.mock('$server/services/join/requests.service', () => ({
  listPendingRequests: boundary.listPendingRequests,
}));
vi.mock('$server/services/pulse.service', () => ({ listPending: boundary.listPending }));

import { load } from './+page.server';

const ctx = { tenantId: 'org-a', profileId: 'member-a', db: {} };
const locals = {
  user: { id: 'member-a', supabaseId: 'member-a', role: 'user' },
  tenantCtx: { tenantId: 'org-a' },
};

function invoke(currentLocals: object = locals, kind = 'personal') {
  return load({
    locals: currentLocals,
    parent: async () => ({ activeOrgKind: kind }),
    depends: vi.fn(),
  } as unknown as Parameters<typeof load>[0]);
}

beforeEach(() => {
  vi.resetAllMocks();
  boundary.requireDataset.mockResolvedValue(ctx);
  boundary.datasetCtx.mockResolvedValue(ctx);
  boundary.shellCtx.mockResolvedValue(ctx);
  boundary.hasOrgCapability.mockResolvedValue(false);
  boundary.listFeed.mockResolvedValue({ items: [{ id: 'own-feed' }] });
  boundary.listPendingRequests.mockResolvedValue([]);
  boundary.listPending.mockResolvedValue([{ id: 'review-card' }]);
});

describe('member Notifications loader boundaries', () => {
  it('loads only the scoped feed for an ordinary member and never loads review rows', async () => {
    expect(await invoke()).toEqual({
      requests: [],
      pulseProposals: [],
      inboxItems: [{ id: 'own-feed' }],
      canOpenDaily: false,
    });
    expect(boundary.listFeed).toHaveBeenCalledWith(ctx, { includeResolved: false, limit: 50 });
    expect(boundary.listPendingRequests).not.toHaveBeenCalled();
    expect(boundary.listPending).not.toHaveBeenCalled();
  });

  it('opens the own feed for a role with Overview off and still refuses the review sections', async () => {
    const overviewOff = Object.assign(new Error('overview: view required'), { status: 403 });
    boundary.requireDataset.mockRejectedValue(overviewOff);
    boundary.datasetCtx.mockResolvedValue({ denied: 'overview', verb: 'view' });
    expect(await invoke()).toEqual({
      requests: [],
      pulseProposals: [],
      inboxItems: [{ id: 'own-feed' }],
      canOpenDaily: false,
    });
    expect(boundary.listFeed).toHaveBeenCalledWith(ctx, { includeResolved: false, limit: 50 });
    expect(boundary.listPendingRequests).not.toHaveBeenCalled();
    expect(boundary.listPending).not.toHaveBeenCalled();
  });

  it('offers the daily page only to a role that may view both scheduling and the till', async () => {
    const grant = (...held: string[]) =>
      boundary.hasOrgCapability.mockImplementation(
        async (_locals: unknown, module: string, action: string) =>
          held.includes(`${module}:${action}`),
      );
    grant('scheduling:view');
    expect(await invoke()).toMatchObject({ canOpenDaily: false });
    grant('pos:view');
    expect(await invoke()).toMatchObject({ canOpenDaily: false });
    grant('scheduling:view', 'pos:view');
    expect(await invoke()).toMatchObject({ canOpenDaily: true, requests: [], pulseProposals: [] });
  });

  it('checks current review grants on every load, including after revocation', async () => {
    boundary.hasOrgCapability.mockResolvedValue(true);
    expect(await invoke()).toMatchObject({ pulseProposals: [{ id: 'review-card' }] });
    expect(boundary.listPendingRequests).toHaveBeenCalledWith('org-a');
    boundary.hasOrgCapability.mockResolvedValue(false);
    boundary.listPendingRequests.mockClear();
    boundary.listPending.mockClear();
    expect(await invoke()).toMatchObject({ requests: [], pulseProposals: [] });
    expect(boundary.listPendingRequests).not.toHaveBeenCalled();
    expect(boundary.listPending).not.toHaveBeenCalled();
  });

  it('does not load Pulse review data for a business org or a denied Pulse dataset', async () => {
    boundary.hasOrgCapability.mockResolvedValue(true);
    expect(await invoke(locals, 'business')).toMatchObject({ pulseProposals: [] });
    boundary.datasetCtx.mockResolvedValue({ denied: 'pulse', verb: 'view' });
    expect(await invoke()).toMatchObject({ pulseProposals: [] });
    expect(boundary.listPending).not.toHaveBeenCalled();
  });

  it('rejects signed-out and tenantless requests before loading feed or review rows', async () => {
    for (const currentLocals of [{}, { user: locals.user }]) {
      await expect(invoke(currentLocals)).rejects.toMatchObject({ status: 401 });
    }
    expect(boundary.listFeed).not.toHaveBeenCalled();
    expect(boundary.listPendingRequests).not.toHaveBeenCalled();
    expect(boundary.listPending).not.toHaveBeenCalled();
  });
});
