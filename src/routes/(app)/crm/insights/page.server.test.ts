import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { CoreTx } from '$server/db/with-org-core';
import type { readInstagramProjection } from '$server/services/meta/instagram-request';
import { load } from './+page.server';

const mocks = vi.hoisted(() => ({
  datasetCtx: vi.fn(),
  ownerFilter: vi.fn(),
  projection: vi.fn<typeof readInstagramProjection>(),
  viewer: vi.fn(),
  beforePreparation: vi.fn(),
  atWriter: vi.fn(),
  dashboard: vi.fn(),
}));

vi.mock('$server/auth/dataset-ctx', async () => ({
  isDenied: (await import('$lib/permissions')).isDenied,
  datasetCtx: mocks.datasetCtx,
}));
vi.mock('$server/services/rbac.service', () => ({ ownerFilter: mocks.ownerFilter }));
vi.mock('$server/services/crm-insights.service', () => ({ toSentimentGranularity: () => 'day' }));
vi.mock('$server/services/meta/instagram-request', () => ({
  readInstagramProjection: mocks.projection,
  readInstagramResponseViewer: mocks.viewer,
}));
vi.mock('$server/services/crm-insights-dashboard.service', () => ({
  readCrmInsightsOwnerContacts: mocks.beforePreparation,
  crmInsightsOwnerContacts: mocks.atWriter,
  crmInsightsDashboard: mocks.dashboard,
}));

const ctx = { tenantId: 'org-1', profileId: 'owner-1' } as CoreCtx;
const tx = {} as CoreTx;
const locals: App.Locals = {};
const event = () =>
  ({
    locals,
    url: new URL('http://localhost/crm/insights'),
    setHeaders: vi.fn(),
    depends: vi.fn(),
  }) as unknown as Parameters<typeof load>[0];

describe('CRM Insights owner-contact read', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.datasetCtx.mockResolvedValue(ctx);
    mocks.ownerFilter.mockResolvedValue(ctx.profileId);
    mocks.beforePreparation.mockResolvedValue(['contact-1', 'contact-2']);
    mocks.atWriter.mockResolvedValue(['contact-1', 'contact-2']);
    mocks.dashboard.mockResolvedValue({});
  });

  it('returns the dataset denial before preparing or reading owner contacts', async () => {
    const denied = { denied: 'crm', verb: 'view' };
    mocks.datasetCtx.mockResolvedValue(denied);

    expect(await load(event())).toEqual({ crm: denied });
    expect(mocks.datasetCtx).toHaveBeenCalledWith(locals, 'crm');
    expect(mocks.ownerFilter).not.toHaveBeenCalled();
    expect(mocks.beforePreparation).not.toHaveBeenCalled();
    expect(mocks.projection).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'rechecks viewer and locked owner contacts when Instagram is On=%s',
    async (includeInstagram) => {
      mocks.projection.mockResolvedValue({ includeInstagram, revision: 2 });
      await load(event());

      expect(mocks.beforePreparation).toHaveBeenCalledWith(ctx, ctx.profileId);
      expect(mocks.dashboard).toHaveBeenCalledWith(
        ctx,
        expect.objectContaining({
          ownerId: ctx.profileId,
          ownerContactIds: ['contact-1', 'contact-2'],
          instagram: { includeInstagram, revision: 2 },
        }),
      );
      const accepts = mocks.projection.mock.calls[0]?.[3];
      if (!accepts) throw new Error('Expected the accepting-writer authority check');

      const can = vi.fn().mockReturnValue(false);
      const ownerScoped = vi.fn().mockReturnValue(false);
      mocks.viewer.mockResolvedValue({ can, ownerScoped });
      expect(await accepts(tx)).toBe(false);
      expect(can).toHaveBeenCalledWith('crm', 'view');
      expect(mocks.atWriter).not.toHaveBeenCalled();

      can.mockReturnValue(true);
      expect(await accepts(tx)).toBe(false);
      expect(mocks.atWriter).not.toHaveBeenCalled();

      ownerScoped.mockReturnValue(true);
      expect(await accepts(tx)).toBe(true);
      expect(mocks.viewer).toHaveBeenCalledWith(tx, ctx, false);
      expect(mocks.atWriter).toHaveBeenCalledWith(tx, ctx, ctx.profileId, true);
      mocks.atWriter.mockResolvedValue(['contact-1']);
      expect(await accepts(tx)).toBe(false);
    },
  );
});
