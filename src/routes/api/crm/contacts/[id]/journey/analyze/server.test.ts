import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from './$types';
import type { CoreTx } from '$server/db/with-org-core';
import type { analyzeJourney as serviceAnalyzeJourney } from '$server/services/crm-journey.service';
import type { InstagramPolicy } from '$server/services/meta/instagram-policy.service';
import { POST } from './+server';

const stubs = vi.hoisted(() => ({
  requireFeature: vi.fn(),
  requireDataset: vi.fn(),
  requireOrgCapability: vi.fn(),
  ownerFilter: vi.fn(),
  instagramRequestPolicy: vi.fn(),
  readJourneyTarget: vi.fn(),
  analyzeJourney: vi.fn<typeof serviceAnalyzeJourney>(),
  readInstagramResponseViewer: vi.fn(),
  guardInstagramResponse: vi.fn(),
  qualifiedInstagramFetch: vi.fn(),
  withLockedInstagramPolicy: vi.fn(),
}));

vi.mock('$server/services/entitlements.service', () => ({
  requireFeature: stubs.requireFeature,
}));
vi.mock('$server/auth/dataset-ctx', () => ({
  requireDataset: stubs.requireDataset,
  datasetCtx: vi.fn(async () => ({ denied: 'finance' })),
  isDenied: () => true,
}));
vi.mock('$server/services/rbac.service', () => ({
  ownerFilter: stubs.ownerFilter,
  requireOrgCapability: stubs.requireOrgCapability,
}));
vi.mock('$server/services/crm-journey.service', () => ({
  analyzeJourney: stubs.analyzeJourney,
  readJourneyTarget: stubs.readJourneyTarget,
}));
vi.mock('$server/services/meta/instagram-request', () => ({
  instagramRequestPolicy: stubs.instagramRequestPolicy,
  readInstagramResponseViewer: stubs.readInstagramResponseViewer,
  guardInstagramResponse: stubs.guardInstagramResponse,
  qualifiedInstagramFetch: stubs.qualifiedInstagramFetch,
}));
vi.mock('$server/services/meta/instagram-policy.service', () => ({
  withLockedInstagramPolicy: stubs.withLockedInstagramPolicy,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, run: (tx: CoreTx) => Promise<unknown>) => run(tx),
}));

const tx = {} as CoreTx;
const scope = { tenantId: 'org-a', profileId: 'viewer-a' };
const runtime = {};
const id = 'b480400f-9674-42a0-b6ed-bd14f6ce5bf6';
const response = [{ id: 'ai:mock', type: 'ai' as const, label: 'Permitted inference', at: null }];
const write = vi.fn(async (_tx: CoreTx) => true);
const fetch = vi.fn();
const event = {
  locals: { user: { role: 'member' } },
  params: { id },
  platform: { instagramWriter: {} },
} as unknown as RequestEvent;

let current: InstagramPolicy;
let owner: string | null;
let canEdit: boolean;
let ownerScoped: boolean;

function setPolicy(enabled: boolean) {
  current = { mode: 'qualified', enabled, revision: 1 };
  stubs.instagramRequestPolicy.mockResolvedValue({ policy: current, runtime });
}

beforeEach(() => {
  vi.resetAllMocks();
  setPolicy(true);
  owner = scope.profileId;
  canEdit = true;
  ownerScoped = true;
  write.mockResolvedValue(true);
  stubs.requireDataset.mockResolvedValue(scope);
  stubs.ownerFilter.mockResolvedValue(scope.profileId);
  stubs.readJourneyTarget.mockImplementation(async () => ({ owner_id: owner }));
  stubs.readInstagramResponseViewer.mockImplementation(async () => ({
    can: (_module: string, action: string) => action !== 'edit' || canEdit,
    ownerScoped: () => ownerScoped,
  }));
  stubs.qualifiedInstagramFetch.mockReturnValue(fetch);
  stubs.withLockedInstagramPolicy.mockImplementation(async (_ctx, _runtime, run) =>
    run(tx, current),
  );
  stubs.analyzeJourney.mockImplementation(async (_ctx, _id, options) => {
    if (!options?.excludeInstagram) await options?.persist?.(write);
    return response;
  });
});

describe('contact Journey analysis admission', () => {
  it('admits an entitled CRM editor and stores once under the current policy', async () => {
    const result = await POST(event);
    expect(stubs.requireFeature).toHaveBeenCalledWith(event.locals, 'ai');
    expect(stubs.requireDataset).toHaveBeenCalledWith(event.locals, 'crm');
    expect(stubs.requireOrgCapability).toHaveBeenCalledWith(event.locals, 'crm', 'edit');
    expect(stubs.analyzeJourney).toHaveBeenCalledWith(
      scope,
      id,
      expect.objectContaining({ excludeInstagram: false, allowFinance: false, fetch }),
    );
    expect(write).toHaveBeenCalledExactlyOnceWith(tx);
    expect(await result.json()).toEqual({ milestones: response });
    expect(result.headers.get('cache-control')).toBe('private, no-store');
  });

  it('offers an Off preview and binds submission and response to the same Off revision', async () => {
    setPolicy(false);
    const result = await POST(event);
    expect(await result.json()).toEqual({ milestones: response, preview: true });
    expect(write).not.toHaveBeenCalled();
    const binding = stubs.qualifiedInstagramFetch.mock.calls[0][3];
    expect(stubs.guardInstagramResponse).toHaveBeenCalledWith(
      scope,
      event.platform,
      runtime,
      1,
      binding,
      false,
    );
    expect(stubs.qualifiedInstagramFetch).toHaveBeenCalledWith(scope, runtime, 1, binding, false);
    expect(await binding(tx)).toBe(true);
    owner = 'reassigned';
    expect(await binding(tx)).toBe(false);
  });

  it.each(['revision', 'owner', 'capability', 'owner scope'])(
    'rejects a generated result when %s changes before persistence',
    async (change) => {
      stubs.analyzeJourney.mockImplementation(async (_ctx, _id, options) => {
        if (change === 'revision') current = { mode: 'qualified', enabled: true, revision: 3 };
        if (change === 'owner') owner = 'reassigned';
        if (change === 'capability') canEdit = false;
        if (change === 'owner scope') ownerScoped = false;
        await options?.persist?.(write);
        return response;
      });
      await expect(POST(event)).rejects.toMatchObject({ status: 404 });
      expect(write).not.toHaveBeenCalled();
      expect(stubs.guardInstagramResponse).not.toHaveBeenCalled();
    },
  );

  it('rejects an unqualified scope or an out-of-scope contact before invoking the model', async () => {
    owner = 'other-user';
    await expect(POST(event)).rejects.toMatchObject({ status: 404 });
    stubs.instagramRequestPolicy.mockResolvedValue({ policy: { mode: 'unqualified' }, runtime });
    await expect(POST(event)).rejects.toMatchObject({ status: 404 });
    expect(stubs.analyzeJourney).not.toHaveBeenCalled();
  });

  it('stops before target lookup when the AI entitlement is denied', async () => {
    stubs.requireFeature.mockRejectedValue({ status: 403 });
    await expect(POST(event)).rejects.toMatchObject({ status: 403 });
    expect(stubs.readJourneyTarget).not.toHaveBeenCalled();
    expect(stubs.analyzeJourney).not.toHaveBeenCalled();
  });

  it('rejects a missing contact id before target lookup', async () => {
    await expect(POST({ ...event, params: {} })).rejects.toMatchObject({ status: 404 });
    expect(stubs.readJourneyTarget).not.toHaveBeenCalled();
    expect(stubs.analyzeJourney).not.toHaveBeenCalled();
  });
});
