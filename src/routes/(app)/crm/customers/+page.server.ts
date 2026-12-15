import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied, viewableModules } from '$server/auth/dataset-ctx';
import { ownerFilter, shouldMaskSensitive } from '$server/services/rbac.service';
import {
  rankContactsPageCached,
  listTags,
  getMetaKeys,
  listContactChannels,
  type RankFilters,
} from '$server/services/crm-contacts.service';
import {
  hideRankedContactChannels,
  visibleRosterChannelFilter,
  visibleRosterMetaKeys,
} from '$server/services/crm-channel-visibility';
import { matchingAutoTagIds } from '$server/services/crm-scoring';
import { ServerTiming } from '$lib/server/server-timing';
import { loadCustomPropertyBundle } from '$server/services/custom-property-bundle.service';

/** Server-mode page size — mirrored by the page's request manager. */
const PAGE_SIZE = 100;

/**
 * URL → server filters. The page persists its complete filter state in the URL
 * (shareable links, reload-safe), and both this SSR load and the client
 * request manager resolve rows through the same `rankContactsPage` contract as
 * `GET /api/crm/contacts`.
 *
 * The table axes use the shared `data-table/kit` wire format (spec 2026-09-28
 * §T3): `q`, `sort=<column>:<dir>`, and one `f.<column>` per active column
 * filter. Tag / reserved / awaiting are column filters (`f.tags`, `f.reserved`,
 * `f.awaiting`); their historical `tag` / `reserved` / `awaiting` params are
 * redirected to that form (`_legacyFilterRedirect`). `scoreMin`/`scoreMax`/`temp`
 * stay page params.
 */
/** Column key (what the URL carries) → the service's sort name. */
const COLUMN_SORT: Record<string, RankFilters['sort']> = {
  score: 'score',
  recent: 'recent',
  name: 'name',
  revenue: 'revenue',
  msgs: 'frequency',
  icp: 'icp',
};
function filtersFromUrl(q: URLSearchParams): RankFilters {
  const csv = (k: string) => q.get(`f.${k}`) || undefined;
  const num = (k: string) => (q.has(k) ? Number(q.get(k)) : undefined);
  let minScore = num('scoreMin');
  let maxScore = num('scoreMax');
  // Temperature is a score band (hot ≥75, warm 50–74, cold <50) — fold it into
  // the score range by intersection so temp + explicit range compose.
  const temp = q.get('temp');
  if (temp === 'hot') minScore = Math.max(minScore ?? 75, 75);
  else if (temp === 'warm') {
    minScore = Math.max(minScore ?? 50, 50);
    maxScore = Math.min(maxScore ?? 74, 74);
  } else if (temp === 'cold') maxScore = Math.min(maxScore ?? 49, 49);
  const [sortColumn, sortDir] = (q.get('sort') ?? '').split(':');
  const pageNum = Math.max(1, num('page') ?? 1);
  return {
    search: q.get('q') || undefined,
    stage: csv('stage'),
    funnelStage: csv('funnel'),
    channel: csv('channel'),
    origin: csv('origin'),
    verified: csv('verified'),
    sex: csv('sex'),
    tagId: csv('tags'),
    reservedOnly: csv('reserved') === '1' || undefined,
    awaitingReply: csv('awaiting') === '1' || undefined,
    minScore,
    maxScore,
    sort: COLUMN_SORT[sortColumn],
    sortDir: sortDir === 'asc' ? 'asc' : sortDir === 'desc' ? 'desc' : undefined,
    limit: PAGE_SIZE,
    maxLimit: PAGE_SIZE,
    offset: (pageNum - 1) * PAGE_SIZE,
  };
}

/** Old bookmarks: `?tag=<id>` / `?reserved=1` / `?awaiting=1` were toolbar
 *  toggles; they are column filters now. `null` when nothing to rewrite. */
export function _legacyFilterRedirect(url: URL): string | null {
  const legacy: Record<string, string> = {
    tag: 'tags',
    reserved: 'reserved',
    awaiting: 'awaiting',
  };
  if (!Object.keys(legacy).some((k) => url.searchParams.has(k))) return null;
  const p = new URLSearchParams(url.search);
  for (const [from, column] of Object.entries(legacy)) {
    const v = p.get(from);
    p.delete(from);
    if (v && (from === 'tag' || v === '1') && !p.has(`f.${column}`)) p.set(`f.${column}`, v);
  }
  const search = p.toString();
  return search ? `${url.pathname}?${search}` : url.pathname;
}

export const load: PageServerLoad = async ({ locals, depends, parent, url, setHeaders }) => {
  const legacyTarget = _legacyFilterRedirect(url);
  if (legacyTarget) redirect(308, legacyTarget);
  const timing = new ServerTiming();
  const ctx = await datasetCtx(locals, 'crm');
  if (isDenied(ctx)) return { crm: ctx }; // rendered by DataSource (spec 039)
  depends('crm:contacts');

  // Server-mode page (spec 2026-08-13 §S5): ONE page of rows, never the
  // roster — the old full-roster path shipped a 12MB devalue payload per
  // visit. Every later interaction is a scoped GET /api/crm/contacts.
  const parentData = await parent();
  const hidden = parentData.whatsappEnabled === false ? ['whatsapp'] : [];
  const [ownerId, maskSensitive] = await timing.measure('crm_authz', () =>
    Promise.all([ownerFilter(locals, 'crm'), shouldMaskSensitive(locals, 'crm')]),
  );
  // Finance decoration is FINANCE data: without finance view the rank query never joins it (spec 039).
  const finDenied = isDenied(await datasetCtx(locals, 'finance'));
  const requested = filtersFromUrl(url.searchParams);
  const filters: RankFilters = {
    ...requested,
    hideWhatsAppActivity: hidden.includes('whatsapp') || undefined,
    channel: visibleRosterChannelFilter(requested.channel, hidden),
    ownerId,
    maskSensitive,
    withoutFinance: finDenied,
  };

  const [pageRes, tags, metaKeys, channels] = await Promise.all([
    timing.measure('crm_rank', () => rankContactsPageCached(ctx, filters)),
    timing.measure('crm_tags', () => listTags(ctx, 'crm')),
    // Meta columns come from the org-wide distinct-key set, not from scanning
    // shipped rows (the page only has 100 of them now).
    timing.measure('crm_meta', () => getMetaKeys(ctx)),
    timing.measure('crm_channels', () => listContactChannels(ctx)),
  ]);

  // Decorate ONLY the returned page — mirrors GET /api/crm/contacts so SSR and
  // client-fetched pages are shape-identical.
  const autoTags = tags.filter((t) => t.kind === 'auto' && t.rule != null);
  const withAutoTags = pageRes.rows.map((row) =>
    hideRankedContactChannels(
      autoTags.length ? { ...row, auto_tag_ids: matchingAutoTagIds(row, autoTags) } : row,
      hidden,
    ),
  );
  // Personal orgs de-emphasize the sales funnel (WP2). Finance decoration is
  // already page-bounded in the rank query; hide it here without a second scan.
  const financeEnabled = parentData.activeOrgKind !== 'personal' && pageRes.financeEnabled;
  const contacts = financeEnabled
    ? withAutoTags
    : withAutoTags.map(({ finance: _finance, ...contact }) => contact);
  const customProperties = await loadCustomPropertyBundle(
    locals,
    ctx,
    'crm.customers',
    contacts.map((contact) => contact.contact_id),
  );
  setHeaders({ 'Server-Timing': timing.headerValue() });

  return {
    crm: {
      contacts,
      customProperties,
      total: pageRes.total ?? pageRes.rows.length,
      tags,
      metaKeys: visibleRosterMetaKeys(metaKeys, hidden),
      channels: channels.filter((channel) => !hidden.includes(channel)),
      orgId: ctx.tenantId,
      financeEnabled,
      pageSize: PAGE_SIZE,
    },
  };
};
