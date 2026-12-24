import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import {
  adDataExtent,
  campaignBreakdown,
  extentToRange,
  listConnections,
  type DataExtent,
  type DateRange,
} from '$server/services/meta/meta-insights.service';
import { loadCustomPropertyBundle } from '$server/services/custom-property-bundle.service';
import { readInstagramProjection } from '$server/services/meta/instagram-request';

export const load: PageServerLoad = async ({ locals, url, platform, depends, setHeaders }) => {
  const ctx = await datasetCtx(locals, 'ads');
  if (isDenied(ctx)) return { ads: ctx }; // rendered by DataSource (spec 039)
  depends('ads:data');
  depends('app:plugins');
  const projection = await readInstagramProjection(ctx, platform, setHeaders);

  const connections = await listConnections(ctx, projection?.includeInstagram);
  const hasConnection = connections.some((c) => c.status !== 'revoked');

  const extent: DataExtent = hasConnection
    ? await adDataExtent(ctx)
    : { minDate: null, maxDate: null };
  // No ?from=&to= at all → default to the org's FULL ad-data history.
  const hasExplicitRange = url.searchParams.has('from') || url.searchParams.has('to');
  const defaultRange = extentToRange(extent);
  const range: DateRange = hasExplicitRange
    ? {
        from: url.searchParams.get('from') || defaultRange.from,
        to: url.searchParams.get('to') || defaultRange.to,
      }
    : defaultRange;

  // Fetch all three levels so the table can expand campaign → ad set → ad in one
  // hierarchy with API-accurate metrics at every level (reach isn't additive, so
  // we can't derive parents by summing children — each level comes from Postgres).
  const [campaigns, adsets, ads] = hasConnection
    ? await Promise.all([
        campaignBreakdown(ctx, range, 'campaign'),
        campaignBreakdown(ctx, range, 'adset'),
        campaignBreakdown(ctx, range, 'ad', projection),
      ])
    : [[], [], []];

  const customProperties = await loadCustomPropertyBundle(
    locals,
    ctx,
    'socials.campaigns',
    campaigns.flatMap((campaign) =>
      campaign.campaignId == null ? [] : [`c:${campaign.campaignId}`],
    ),
  );

  return { ads: { range, hasConnection, campaigns, adsets, ads, extent, customProperties } };
};
