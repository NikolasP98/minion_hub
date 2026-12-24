import { visibleFunnelFields } from '$server/services/crm-funnel-visibility';
import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied, viewableModules } from '$server/auth/dataset-ctx';
import { hasOrgCapability, ownerFilter, shouldMaskSensitive } from '$server/services/rbac.service';
import {
  getContact,
  getContactTimeline,
  getContactTags,
  rankContacts,
  listTags,
} from '$server/services/crm-contacts.service';
import { evaluateTagRule } from '$server/services/crm-scoring';
import { contactFinanceSummary, contactCashflow } from '$server/services/crm-finance.service';
import { contactConnections } from '$server/services/connections.service';
import { contactJourney } from '$server/services/crm-journey.service';
import { listBookings } from '$server/services/scheduling-bookings.service';
import { uuidParamOr404 } from '$server/utils/uuid-param';
import { listGuardians } from '$server/services/crm-guardians.service';
import { describeFirstTouch } from '$server/services/doors.service';
import { loadCustomPropertyBundle } from '$server/services/custom-property-bundle.service';
import { withPosOffersAccess } from '$server/services/pos-offers-access.service';
import { readInstagramProjection } from '$server/services/meta/instagram-request';

export const load: PageServerLoad = async ({
  locals,
  params,
  depends,
  parent,
  platform,
  setHeaders,
}) => {
  const ctx = await datasetCtx(locals, 'crm');
  if (isDenied(ctx)) return { crm: ctx }; // rendered by DataSource (spec 039)
  depends('crm:contact', 'app:plugins');
  const id = uuidParamOr404(params.contactId);
  // Foreign datasets through their OWN handles (spec 039); a denied one degrades its section.
  const fin = await datasetCtx(locals, 'finance');
  const canViewFinance = !isDenied(fin);
  const sched = await datasetCtx(locals, 'scheduling');
  const viewable = await viewableModules(locals, [
    'scheduling',
    'stock',
    'finance',
    'sales',
    'support',
  ]);
  // contactConnections keys groups by feature id ('finances' for the finance module).
  const viewableFeatures = new Set<string>(
    [...viewable].map((m) => (m === 'finance' ? 'finances' : m)),
  );
  // Personal orgs get the ContactCashflow bridge (fin_transactions) instead of
  // the business ContactFinance summary (fin_invoices) — WP2.
  const { activeOrgKind } = await parent();
  const isPersonal = activeOrgKind === 'personal';

  // Record-level (if-owner) scope: a scoped caller can only open contacts they
  // own — a non-owned id 404s rather than leaking existence. Field-level scope
  // masks the contact's PII (phone/email) below the crm sensitive field level.
  const [ownerId, maskPii, maskBookingPii, canEditCrm] = await Promise.all([
    ownerFilter(locals, 'crm'),
    shouldMaskSensitive(locals, 'crm'),
    shouldMaskSensitive(locals, 'scheduling'),
    hasOrgCapability(locals, 'crm', 'edit'),
  ]);
  const record = await getContact(ctx, id, ownerId, maskPii);
  if (!record) throw error(404, 'Contact not found');
  const projection = await readInstagramProjection(ctx, platform, setHeaders);
  const instagramOff = projection?.includeInstagram === false;
  const hiddenChannels = instagramOff ? ['instagram'] : [];
  const affectedByInstagram =
    hiddenChannels.length > 0 &&
    record.identities.some((identity) => identity.channel === 'instagram');

  const [timeline, contactTags, allTags, ranked] = await Promise.all([
    getContactTimeline(ctx, id, 200, hiddenChannels),
    getContactTags(ctx, id),
    listTags(ctx, 'crm'),
    // Same principal scope as `getContact` above — an unscoped/masked `score`
    // row here would leak `_relationship` back to a masked caller even though
    // `getContact` correctly hid it (F1a).
    affectedByInstagram
      ? Promise.resolve([])
      : rankContacts(ctx, {
          contactId: id,
          limit: 1,
          ownerId,
          maskSensitive: maskPii,
          withoutFinance: isDenied(fin),
          ...(instagramOff && { instagramProjection: `off:${projection.revision}` as const }),
        }),
  ]);

  // Auto-tags are derived live from the scored row (never stored as contact_tags).
  const score = ranked[0] ?? null;
  const autoTags = score
    ? allTags.filter(
        (t) => t.kind === 'auto' && t.rule != null && evaluateTagRule(t.rule, score as never),
      )
    : [];

  const [
    finance,
    cashflow,
    connections,
    journey,
    bookings,
    guardians,
    customProperties,
    canShowOffers,
  ] = await Promise.all([
    isPersonal || isDenied(fin) ? Promise.resolve(null) : contactFinanceSummary(fin, id),
    isPersonal && !isDenied(fin) ? contactCashflow(fin, id) : Promise.resolve(null),
    contactConnections(ctx, id, activeOrgKind, viewableFeatures),
    contactJourney(ctx, id, canViewFinance, affectedByInstagram),
    // Fail-soft: scheduling can be disabled/absent for this org — the contact
    // page must not 500 over an optional section (mirrors the stock-accrual
    // try/catch in load-bookings-view.ts).
    isDenied(sched)
      ? Promise.resolve([])
      : listBookings(sched, {
          crmContactId: id,
          limit: 20,
          maskAttendeePii: maskBookingPii,
        }).catch(() => []),
    listGuardians(ctx, id, ownerId),
    // Guardian candidates are not loaded here: the picker fetches them on use
    // (GET /api/crm/contacts/[id]/guardians?candidates=1, CRM edit, dob masked).
    // Overview card custom properties (spec 2026-09-28 Bundle F).
    loadCustomPropertyBundle(locals, ctx, 'crm.customers', [id]),
    // Occupancy only. The POS endpoint independently admits and reads offers
    // on click. A failed optional contribution must not fail the CRM page.
    withPosOffersAccess(ctx, locals, id, () => undefined)
      .then(({ allowed }) => allowed)
      .catch(() => {
        console.warn('[crm-contact] POS offers authority unavailable');
        return false;
      }),
  ]);

  const origin = await describeFirstTouch(ctx, record.contact.firstTouch).catch(() => null);
  const contact = {
    ...record.contact,
    customFields: visibleFunnelFields({ ...record.contact.customFields }, instagramOff),
  };
  if (affectedByInstagram) {
    delete contact.customFields._journey;
    delete contact.customFields._relationship;
  }

  return {
    crm: {
      origin,
      contact,
      identities: record.identities.filter(
        (identity) => !hiddenChannels.includes(identity.channel),
      ),
      stats: affectedByInstagram ? null : record.stats,
      // Party-spine identity (doc_number / dob / derived age) — the authority for
      // DNI + date of birth on this page, replacing custom_fields.dni / .edad.
      party: record.party,
      score,
      timeline,
      contactTags,
      allTags,
      autoTags,
      finance,
      cashflow,
      connections,
      journey,
      instagramRevision: projection?.revision ?? null,
      canAnalyzeFunnel: !instagramOff && canEditCrm,
      journeyAccess: {
        canAnalyze: canEditCrm && (locals.entitlements?.features.includes('ai') ?? true),
        canViewFinance,
        ownerScope: ownerId ?? null,
      },
      bookings,
      guardians,
      customProperties,
      canShowOffers,
      useOffersSlot: env.HUB_MODULE_SLOTS_PILOT === 'on',
      // Display hint only (the server enforces it): masked fields are read-only when false.
      canEditSensitiveFields: !maskPii,
    },
  };
};
