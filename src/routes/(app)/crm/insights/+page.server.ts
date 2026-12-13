import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { ownerFilter } from '$server/services/rbac.service';
import { toSentimentGranularity } from '$server/services/crm-insights.service';
import {
  readInstagramProjection,
  readInstagramResponseViewer,
} from '$server/services/meta/instagram-request';
import { withOrgCore } from '$server/db/with-org-core';
import {
  crmInsightsDashboard,
  crmInsightsOwnerContacts,
  type CrmInsightsRange,
} from '$server/services/crm-insights-dashboard.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const RANGE_DAYS: Record<string, number> = { '30d': 30, '90d': 90, '365d': 365 };

export const load: PageServerLoad = async ({ locals, url, platform, setHeaders, depends }) => {
  const ctx = await datasetCtx(locals, 'crm');
  if (isDenied(ctx)) return { crm: ctx }; // rendered by DataSource (spec 039)
  depends('app:plugins');
  const ownerId = await ownerFilter(locals, 'crm');
  const wasAdmin = locals.user?.role === 'admin';
  let ownerContactIds: string[] | undefined;
  const instagram = await readInstagramProjection(ctx, platform, setHeaders, async (tx) => {
    const caps = await readInstagramResponseViewer(tx, ctx, wasAdmin);
    if (caps && !caps.can('crm', 'view')) return false;
    const currentOwnerId = caps?.ownerScoped('crm') ? ctx.profileId : undefined;
    if (ownerId !== currentOwnerId) return false;
    if (!ownerId) return true;
    const current = await crmInsightsOwnerContacts(tx, ctx, ownerId, true);
    return JSON.stringify(ownerContactIds) === JSON.stringify(current);
  });
  if (ownerId && instagram && instagram.revision !== 'unavailable')
    ownerContactIds = await withOrgCore(ctx, (tx) => crmInsightsOwnerContacts(tx, ctx, ownerId));

  const requestedRange = url.searchParams.get('range') ?? '90d';
  const range: CrmInsightsRange =
    requestedRange === '30d' ||
    requestedRange === '90d' ||
    requestedRange === '365d' ||
    requestedRange === 'all'
      ? requestedRange
      : 'all';
  const sentGranularity = toSentimentGranularity(url.searchParams.get('sent'));
  const now = Date.now();
  const days = RANGE_DAYS[range];
  const fromIso = (
    range === 'all' || !days ? new Date(0) : new Date(now - days * DAY_MS)
  ).toISOString();
  const toIso = new Date(now).toISOString();

  // Same record-level scope as the sibling /crm dashboard and /crm/customers
  // loaders. crmInsightsDashboard itself decides which sub-results can be
  // scoped for real vs. gated to a no-data shape — see its doc comment.
  const dashboard = await crmInsightsDashboard(ctx, {
    range,
    sentimentGranularity: sentGranularity,
    fromIso,
    toIso,
    ownerId,
    ownerContactIds,
    instagram,
  });

  return {
    crm: {
      ...dashboard,
      range,
      sentGranularity,
    },
  };
};
