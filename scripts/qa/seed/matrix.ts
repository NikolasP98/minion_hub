/**
 * The seed permutation matrix — spec §4. Every row a seed module writes is
 * registered against one of these ids (scripts/qa/seed/index.ts fails if any
 * id here is never registered, and the contract test fails if any registered
 * id doesn't resolve to the state it promises). Add a permutation by adding
 * an entry here + the row (or, for a contrast, the deliberate absence of one)
 * in the owning domain module + (usually) one assertion in
 * `seed.contract.test.ts` — see README.md.
 *
 * A few permutations are "vs default" / "vs missing" CONTRASTS — the point of
 * the fixture is that no row exists (crm_settings absent for the personal
 * org, an org with zero scheduling kinds, a contact with no activity stats).
 * These register with `expect: 'absent'` (see db.ts's `RowRef`) instead of
 * inventing a separate matrix concept — same {table,where}, the contract test
 * just flips the assertion.
 */

import {
  PLUGINS_OFF_ORG_MATRIX_ID,
  PLUGIN_PROOF_MODULES,
  PLUGIN_PROOF_ORGS,
  PLUGIN_PROOF_PERSONAS,
  pluginProofId,
} from './plugin-off-ids';

export interface MatrixEntry {
  readonly id: string;
  readonly domain:
    | 'tenancy'
    | 'crm'
    | 'catalog'
    | 'pos'
    | 'activity'
    | 'scheduling'
    | 'stock'
    | 'finances'
    | 'attachments'
    | 'jobs'
    | 'gateway'
    | 'custom-properties'
    | 'formula-columns'
    | 'formula-variables'
    | 'column-presentation'
    | 'ui-audit'
    | 'inbox'
    | 'release'
    | 'pulse'
    | 'doors'
    | 'entitlements'
    | 'plugin-off';
  readonly why: string;
}

export const MATRIX_VERSION = 'qa-seed-v1';

/** Dormant L1's native-only matrix; deliberately excluded from the application seed. */
export const GATEWAY_SESSION_AUTHORITY_MATRIX: readonly MatrixEntry[] = ['a', 'b'].map(
  (tenant) => ({
    id: `gateway.session-authority.${tenant}`,
    domain: 'gateway',
    why: `Disposable tenant ${tenant.toUpperCase()} with owner/read-only personas and distinct key/ID/incarnation bindings; fixture-only held/definition controls, no shipping authority`,
  }),
);

export const MATRIX: readonly MatrixEntry[] = [
  ...[
    PLUGINS_OFF_ORG_MATRIX_ID,
    PLUGIN_PROOF_PERSONAS.bAdmin,
    PLUGIN_PROOF_PERSONAS.bMember,
    PLUGIN_PROOF_PERSONAS.bStaff,
    PLUGIN_PROOF_PERSONAS.both,
  ].map((id) => ({
    id,
    domain: 'tenancy' as const,
    why: 'Spec 208 business tenants and browser roles',
  })),
  {
    id: 'entitlements.org.plugins-off',
    domain: 'entitlements',
    why: 'Spec 208 plugin screens require the AI feature',
  },
  ...PLUGIN_PROOF_ORGS.flatMap((org) =>
    [
      ...PLUGIN_PROOF_MODULES.map((module) => `module.${module}`),
      'contact',
      'whatsapp.identity',
      'telegram.identity',
      'whatsapp.messages',
      'telegram.messages',
      'account',
      'rule.enabled',
      'rule.disabled',
      'rule.sibling',
      'reminders',
      'claim',
      'door',
      'flow',
    ].map((entry) => ({
      id: pluginProofId(org, entry),
      domain: 'plugin-off' as const,
      why: 'Spec 208 W0 matched WhatsApp and Telegram browser fixtures',
    })),
  ),
  ...['business', 'personal'].flatMap((kind) =>
    ['clinic', 'extras'].map((app) => ({
      id: `tenancy.org-app.${kind}.${app}`,
      domain: 'tenancy' as const,
      why: `spec 156: the creation trigger gives the ${kind} org ${app} without changing module switches`,
    })),
  ),
  ...['owner', 'staff', 'admin'].map((key) => ({
    id: `tenancy.user.branding-${key}`,
    domain: 'tenancy' as const,
    why: 'Independent branding actors across five fixture organizations without changing established persona memberships',
  })),
  ...['short', 'long', 'custom', 'minion', 'maximum'].map((key) => ({
    id: `tenancy.branding.${key}`,
    domain: 'tenancy' as const,
    why: 'Shared Hub identity: automatic short/long fallback, custom, explicit MINION and 15-grapheme width boundary',
  })),
  ...[
    'tenancy.org.organization-roles',
    'tenancy.role.organization-administrator',
    'tenancy.user.organization-owner',
    'tenancy.user.organization-member',
    'tenancy.user.organization-missing-role',
  ].map((id) => ({
    id,
    domain: 'tenancy' as const,
    why: 'New organization local Administrator, explicit default membership and fail-closed missing assignment contrasted with legacy fixtures',
  })),
  ...['owner', 'admin', 'manager', 'staff', 'viewer'].map((key) => ({
    id: `tenancy.system-role.${key}`,
    domain: 'tenancy' as const,
    why: 'Canonical system role catalog is required for rank and role admission on the schema-only QA snapshot',
  })),
  {
    id: 'tenancy.user.simulation-owner-two-orgs',
    domain: 'tenancy',
    why: 'Independent owner session proves organization switching retires simulation without inheriting foreign roles',
  },
  {
    id: 'tenancy.user.access-manager',
    domain: 'tenancy',
    why: 'Contextual users:manage without settings:manage, independently of simulation eligibility',
  },
  {
    id: 'tenancy.simulation.access-role',
    domain: 'tenancy',
    why: 'Org-local role with access management and own-record/field-limited CRM',
  },
  {
    id: 'tenancy.simulation.empty-role',
    domain: 'tenancy',
    why: 'Org-local role with no module pages and avatar-only simulation exit',
  },
  {
    id: 'tenancy.simulation.crm-limits',
    domain: 'tenancy',
    why: 'Live simulation preserves actual record identity and masks sensitive fields',
  },
  ...['zero-budget', 'unknown', 'duplicate', 'revoked', 'stale-cursor'].map((scenario) => ({
    id: `pulse.digest.${scenario}`,
    domain: 'pulse' as const,
    why: 'Disabled digest: zero spend, persistent unknown fence, logical duplicate, revoked owner and newer accepted cursor',
  })),
  ...['legacy', 'owner', 'other-owner', 'conflict', 'indeterminate'].map((scenario) => ({
    id: `pulse.${scenario}`,
    domain: 'pulse' as const,
    why: 'Pulse owner privacy, revision conflicts and retained uncertain receipt',
  })),
  ...(['owner', 'manager', 'member', 'restricted'] as const).map((persona) => ({
    id: `ui-audit.persona.${persona}-agent`,
    domain: 'ui-audit' as const,
    why: `UI Audit ${persona} login has an active local personal-agent fixture`,
  })),
  {
    id: 'formula.variables.margin-ratio',
    domain: 'formula-variables',
    why: 'persisted POS composite with stable margin primary and ratio auxiliary formatting',
  },
  {
    id: 'formula.variables.legacy-primary',
    domain: 'formula-variables',
    why: 'intact v1 formula and secondary presentation exercise transient upgrade projection',
  },
  {
    id: 'formula.variables.legacy-secondary',
    domain: 'formula-variables',
    why: 'independent numeric source referenced by the intact v1 presentation adapter',
  },
  // ── Calculated-column presentation permissions ──────────────────────
  {
    id: 'presentation.persona.finance-masked-manager',
    domain: 'column-presentation',
    why: 'POS schema manager who cannot inspect finance-derived secondary formula identities',
  },
  {
    id: 'presentation.persona.finance-masked-manager-agent',
    domain: 'column-presentation',
    why: 'presentation manager login has an active local personal-agent fixture',
  },
  {
    id: 'presentation.permission.pos-manager',
    domain: 'column-presentation',
    why: 'durable POS manage capability for presentation configuration tests',
  },
  {
    id: 'presentation.permission.finance-masked',
    domain: 'column-presentation',
    why: 'field_level=0 finance override proves secondary identifiers are redacted for managers',
  },
  {
    id: 'presentation.formula.primary',
    domain: 'column-presentation',
    why: 'numeric calculated column with persisted sign tone and a deterministic secondary display',
  },
  {
    id: 'presentation.formula.secondary',
    domain: 'column-presentation',
    why: 'active numeric calculated column referenced only by presentation metadata',
  },

  // ── Formula column parity fixture ────────────────────────────────────
  {
    id: 'formula.margin.product-price-100',
    domain: 'formula-columns',
    why: 'POS sellable with deterministic 100.00 sale price for native/formula margin parity',
  },
  {
    id: 'formula.margin.stock-cost-40',
    domain: 'formula-columns',
    why: 'one-unit recipe row on a stock item whose complete default-warehouse unit cost is 40.00',
  },
  {
    id: 'formula.margin.bin-complete',
    domain: 'formula-columns',
    why: 'valued default-warehouse bin makes formula margin complete rather than partial',
  },
  {
    id: 'formula.persona.finance-masked',
    domain: 'formula-columns',
    why: 'POS viewer whose finance field level hides cost, margin, and dependent formulas',
  },
  {
    id: 'formula.persona.finance-masked-agent',
    domain: 'formula-columns',
    why: 'formula masked login has an active local personal-agent fixture',
  },
  {
    id: 'formula.permission.finance-masked',
    domain: 'formula-columns',
    why: 'durable field_level=0 finance override for transitive formula redaction tests',
  },

  // ── Typed custom table properties ────────────────────────────────────
  {
    id: 'custom.property.text',
    domain: 'custom-properties',
    why: 'bounded text definition with stored text and explicit-null values',
  },
  {
    id: 'custom.property.number-default',
    domain: 'custom-properties',
    why: 'bounded decimal definition whose default projects without a value row',
  },
  {
    id: 'custom.property.date',
    domain: 'custom-properties',
    why: 'date-only definition with min/max and a stored Gregorian date',
  },
  {
    id: 'custom.property.boolean-false',
    domain: 'custom-properties',
    why: 'boolean definition proving false is distinct from null/absence',
  },
  {
    id: 'custom.property.select',
    domain: 'custom-properties',
    why: 'stable active and archived select options',
  },
  {
    id: 'custom.property.multi-select-empty',
    domain: 'custom-properties',
    why: 'bounded multi-select proving an empty collection is stored distinctly',
  },
  {
    id: 'custom.value.false',
    domain: 'custom-properties',
    why: 'stored JSON false value row',
  },
  {
    id: 'custom.value.explicit-null',
    domain: 'custom-properties',
    why: 'stored JSON null suppresses a projected default',
  },
  {
    id: 'custom.value.default-absent',
    domain: 'custom-properties',
    why: 'ABSENT value row projects the definition default at read time',
  },

  // ── Tenancy & identity ────────────────────────────────────────────────
  { id: 'tenancy.org.business', domain: 'tenancy', why: 'FACES-like org, every module on' },
  {
    id: 'tenancy.org.personal',
    domain: 'tenancy',
    why: 'kind=personal; POS/stock/team hidden; zero scheduling kinds (lazy-seed path); zero gateway servers (empty state)',
  },
  {
    id: 'tenancy.org.business.modules-off',
    domain: 'tenancy',
    why: 'app_modules rows disable pos and stock',
  },
  {
    id: 'tenancy.org.business.identity-required',
    domain: 'tenancy',
    why: "pos_settings.requirements.identityDocument='required'",
  },
  { id: 'tenancy.user.owner', domain: 'tenancy', why: 'system role owner' },
  { id: 'tenancy.user.admin', domain: 'tenancy', why: 'system role admin' },
  { id: 'tenancy.user.manager', domain: 'tenancy', why: 'system role manager' },
  { id: 'tenancy.user.staff', domain: 'tenancy', why: 'system role staff' },
  { id: 'tenancy.user.viewer', domain: 'tenancy', why: 'system role viewer' },
  {
    id: 'tenancy.user.custom-role',
    domain: 'tenancy',
    why: 'org_roles key custom-reception sourced from staff, with permission_rules overrides incl. if_owner=true',
  },
  {
    id: 'tenancy.user.legacy-member',
    domain: 'tenancy',
    why: 'only organization_members.role, no member_roles row — the pre-RBAC fallback path',
  },
  { id: 'tenancy.user.platform-admin', domain: 'tenancy', why: "profiles.role='admin'" },
  {
    id: 'tenancy.user.two-orgs',
    domain: 'tenancy',
    why: 'member of both org.business and org.personal',
  },
  { id: 'tenancy.user.service-account', domain: 'tenancy', why: "account_type='service'" },
  {
    id: 'tenancy.user.pending-agent',
    domain: 'tenancy',
    why: "personal_agents.provisioning_status='pending' — lands on onboarding",
  },
  { id: 'tenancy.user.no-org', domain: 'tenancy', why: 'lands on /join' },
  {
    id: 'tenancy.sandbox.hello',
    domain: 'tenancy',
    why: 'one sandbox_elements row on the business org default page, so /sandbox renders something before the assistant has built anything',
  },
  {
    id: 'tenancy.sandbox.kpi',
    domain: 'tenancy',
    why: 'one JSON-described block (spec 049) beside the custom element, so the native block renderer and the spec column are exercised',
  },
  {
    id: 'tenancy.nav.staff-section',
    domain: 'tenancy',
    why: 'a custom "Staff" section with a Sell link and the moved Appointments main (fixed ids), the fixture for instance routing',
  },
  {
    id: 'tenancy.nav.staff-sell-viewer-rule',
    domain: 'tenancy',
    why: 'an explicit can_view=false override on the seeded Staff › Sell link, so the viewer persona proves the 404 path through the override, not just the inherited rule',
  },
  { id: 'tenancy.join.request-pending', domain: 'tenancy', why: 'join_request status=pending' },
  { id: 'tenancy.join.link-expired', domain: 'tenancy', why: 'join_link expires_at in the past' },
  { id: 'tenancy.join.link-revoked', domain: 'tenancy', why: 'join_link revoked=true' },

  // ── CRM ───────────────────────────────────────────────────────────────
  { id: 'crm.contact.dni-verified', domain: 'crm', why: 'party.dni_verified=true, dob populated' },
  {
    id: 'crm.guardian.adult-minor',
    domain: 'crm',
    why: 'adult contact linked as legal guardian of a minor contact',
  },
  { id: 'crm.contact.dni-missing', domain: 'crm', why: 'no party, no doc' },
  { id: 'crm.contact.ruc-company', domain: 'crm', why: "party.type='company', doc_type RUC" },
  { id: 'crm.contact.phone-only', domain: 'crm', why: 'no doc, no email, phone9 only' },
  { id: 'crm.contact.party-null', domain: 'crm', why: 'contact with party_id null' },
  {
    id: 'crm.contact.shared-phone9',
    domain: 'crm',
    why: 'two contacts (own parties) sharing one phone9 — phone9 is a bridge, not an identity',
  },
  {
    id: 'crm.contact.identities-3',
    domain: 'crm',
    why: 'crm_contact_identities rows for whatsapp + instagram + email',
  },
  { id: 'crm.contact.soft-deleted', domain: 'crm', why: 'deleted_at set' },
  { id: 'crm.contact.lifecycle-override', domain: 'crm', why: 'lifecycle_override pins a stage' },
  { id: 'crm.funnel.lead', domain: 'crm', why: "custom_fields._funnel.stage='lead'" },
  { id: 'crm.funnel.opportunity', domain: 'crm', why: "custom_fields._funnel.stage='opportunity'" },
  { id: 'crm.funnel.customer', domain: 'crm', why: "custom_fields._funnel.stage='customer'" },
  { id: 'crm.funnel.loyal', domain: 'crm', why: "custom_fields._funnel.stage='loyal'" },
  {
    id: 'crm.funnel.legacy-id',
    domain: 'crm',
    why: "legacy stage key 'interest' the UI must still render",
  },
  { id: 'crm.rel.user-pinned', domain: 'crm', why: "_relationship.source='user'" },
  { id: 'crm.rel.ai-claimed', domain: 'crm', why: "_relationship.source='ai'" },
  {
    id: 'crm.tag.manual',
    domain: 'crm',
    why: "crm_tags.kind='manual', applied via crm_contact_tags",
  },
  {
    id: 'crm.tag.auto-with-rule',
    domain: 'crm',
    why: "crm_tags.kind='auto' with a rule predicate",
  },
  { id: 'crm.tag.link-booking', domain: 'crm', why: "tag_links entity_kind='booking'" },
  { id: 'crm.tag.link-event-type', domain: 'crm', why: "tag_links entity_kind='event_type'" },
  { id: 'crm.tag.link-product', domain: 'crm', why: "tag_links entity_kind='product'" },
  {
    id: 'crm.tag.event',
    domain: 'crm',
    why: "crm_tags scope='event' — the only scope a booking link may use",
  },
  {
    id: 'crm.tag.catalog',
    domain: 'crm',
    why: "crm_tags scope='catalog' — event types + products",
  },
  {
    id: 'crm.tag.stock',
    domain: 'crm',
    why: "crm_tags scope='stock' — applied to the recipe's child item; the parent recipe + its product inherit it",
  },
  { id: 'crm.tag.link-item', domain: 'crm', why: "tag_links entity_kind='item' (stock item)" },
  {
    id: 'crm.tag.link-orphan',
    domain: 'crm',
    why: 'tag_links row whose entity_id matches nothing',
  },
  {
    id: 'crm.tag.vip',
    domain: 'crm',
    why: "crm_tags 'VIP' (manual), applied to crm.contact.dni-verified — also the tag sched.booking.fully-linked's contact carries, for the calendar's inherited-tag dot",
  },
  {
    id: 'crm.settings.deposit-rule',
    domain: 'crm',
    why: 'custom deposit keywords/label for org.business; org.personal carries no row (defaults)',
  },
  {
    id: 'crm.settings.defaults-personal',
    domain: 'crm',
    why: 'ABSENT: org.personal has no crm_settings row at all (missing row = defaults)',
  },
  {
    id: 'crm.activity.stats-present',
    domain: 'crm',
    why: 'crm_contact_activity_stats row for a busy contact (most contacts intentionally have none)',
  },
  {
    id: 'crm.activity.stats-missing',
    domain: 'crm',
    why: 'ABSENT: crm.contact.dni-missing has no crm_contact_activity_stats row',
  },
  {
    id: 'crm.contact.long-name-emoji',
    domain: 'crm',
    why: 'display_name exactly 120 UTF-16 code units incl. one emoji; party.name matches',
  },

  // ── Catalog ───────────────────────────────────────────────────────────
  {
    id: 'catalog.service.plain',
    domain: 'catalog',
    why: 'plain service, no components, no stk link',
  },
  { id: 'catalog.product.tracked', domain: 'catalog', why: 'uom != unit, backed by a stk_item' },
  {
    id: 'catalog.product.raw-material-link',
    domain: 'catalog',
    why: 'product whose stk_item has a raw-material component edge',
  },
  {
    id: 'catalog.bundle.two-services',
    domain: 'catalog',
    why: 'fin_product_components: two child services',
  },
  {
    id: 'catalog.package.with-validity',
    domain: 'catalog',
    why: 'bundle sellable, metadata.packageValidityDays=90',
  },
  {
    id: 'catalog.package.no-validity',
    domain: 'catalog',
    why: 'bundle sellable, no packageValidityDays',
  },
  {
    id: 'catalog.product.consumption-2-items',
    domain: 'catalog',
    why: 'stk_consumption rows for two stock items',
  },
  { id: 'catalog.sellable.inactive', domain: 'catalog', why: 'active=false' },
  {
    id: 'catalog.product.aliases-and-zone',
    domain: 'catalog',
    why: 'metadata.aliases[] + metadata.zone',
  },
  {
    id: 'catalog.category.service',
    domain: 'catalog',
    why: 'managed colored Select option referenced by seeded sellables',
  },

  // ── POS ───────────────────────────────────────────────────────────────
  {
    id: 'pos.settings.business',
    domain: 'pos',
    why: "methods incl. credit + yape/plin/transfer, card surcharge, emission.mode='shadow', service correction window 168h",
  },
  { id: 'pos.series.beta-01', domain: 'pos', why: "doc_type='01' beta series" },
  { id: 'pos.series.beta-03', domain: 'pos', why: "doc_type='03' beta series" },
  { id: 'pos.shift.open', domain: 'pos', why: "status='open'" },
  { id: 'pos.shift.closed-variance', domain: 'pos', why: 'counted != expected' },
  {
    id: 'pos.ticket.split-tender-with-change',
    domain: 'pos',
    why: 'two payment methods, tendered > total',
  },
  {
    id: 'pos.ticket.credit-tender',
    domain: 'pos',
    why: "method='credit' — negative client_ledger row",
  },
  { id: 'pos.till-result.590', domain: 'pos', why: 'spec 219 worked example: sold 12 May 2026' },
  { id: 'pos.till-result.472', domain: 'pos', why: 'spec 219 worked example: sold 12 May 2026' },
  {
    id: 'pos.till-result.cancelled',
    domain: 'pos',
    why: 'spec 219 worked example: sold 12 May, cancelled 14 May 2026, materials returned',
  },
  { id: 'pos.ticket.voided', domain: 'pos', why: 'voided_at/by set, with reversal rows' },
  {
    id: 'pos.ticket.service-pending-scheduling',
    domain: 'pos',
    why: "service line, booking_id null, non-void — /pos/accounts 'pending scheduling'",
  },
  {
    id: 'pos.ticket.product-on-event',
    domain: 'pos',
    why: "kind='product' line WITH booking_id set (spec 2026-10-10-hub-catalog-service-unification Slice 4) — proves sched.booking-product.paid's derivation and that it never reads as pending/scheduled scheduling (schedule-lines.ts requires kind='service')",
  },
  {
    id: 'pos.ticket.bundle-two-grants',
    domain: 'pos',
    why: 'bundle line grants two package_grants rows',
  },
  {
    id: 'pos.ticket.identity-required-violation-candidate',
    domain: 'pos',
    why: 'party without a doc, in the identity-required org',
  },
  {
    id: 'pos.grant.half-used',
    domain: 'pos',
    why: 'sessions_total=6, 4 live redemptions incl. sched.booking.fully-linked',
  },
  {
    id: 'pos.grant.exhausted',
    domain: 'pos',
    why: 'live redemptions == sessions_total (derived status)',
  },
  { id: 'pos.grant.expired', domain: 'pos', why: 'expires_at in the past (derived status)' },
  { id: 'pos.grant.cancelled', domain: 'pos', why: 'cancelled_at/by set' },
  { id: 'pos.redemption.reversed', domain: 'pos', why: 'reversed_at set, hands the session back' },
  { id: 'pos.plan.open-2-of-3-paid', domain: 'pos', why: '2 of 3 instalment tickets submitted' },
  { id: 'pos.plan.settled', domain: 'pos', why: "status='settled', settled_at set" },
  { id: 'pos.plan.cancelled', domain: 'pos', why: 'cancelled_at/by set' },
  { id: 'pos.ledger.topup', domain: 'pos', why: 'positive amount, kind=topup' },
  { id: 'pos.ledger.deposit', domain: 'pos', why: 'positive amount, kind=deposit' },
  { id: 'pos.ledger.redemption', domain: 'pos', why: 'negative amount, kind=redemption' },
  { id: 'pos.ledger.refund', domain: 'pos', why: 'negative amount, kind=refund' },
  { id: 'pos.ledger.adjustment', domain: 'pos', why: 'signed amount, kind=adjustment' },
  { id: 'pos.emission.accepted', domain: 'pos', why: "status='accepted'" },
  { id: 'pos.emission.rejected', domain: 'pos', why: "status='rejected'" },
  { id: 'pos.emission.error', domain: 'pos', why: "status='error'" },
  {
    id: 'pos.next-offers.contact-x',
    domain: 'pos',
    why: 'bought only P1; C1-C3 bought P1+P2, a voided ticket holds P3 (spec 041 S3)',
  },
  {
    id: 'activity.bookings.90d',
    domain: 'activity',
    why: '~150-250 Mon-Sat 09:00-19:59 Lima bookings over the last 90 days (spec 015)',
  },
  {
    id: 'activity.tickets.90d',
    domain: 'activity',
    why: '~120 submitted/voided POS tickets with lines + cash/card/yape payments on closed daily shifts',
  },
  {
    id: 'activity.invoices.90d',
    domain: 'activity',
    why: '~40 invoices across 8 fin_clients, paid/pending/void, 18% IGV',
  },

  // ── Scheduling ────────────────────────────────────────────────────────
  { id: 'sched.resource.staff-lima', domain: 'scheduling', why: 'America/Lima staff resource' },
  {
    id: 'sched.resource.staff-madrid',
    domain: 'scheduling',
    why: 'Europe/Madrid staff resource — DST edge',
  },
  { id: 'sched.resource.room', domain: 'scheduling', why: "kind='room'" },
  { id: 'sched.resource.equipment', domain: 'scheduling', why: "kind='equipment'" },
  {
    id: 'sched.schedule.default-with-override',
    domain: 'scheduling',
    why: 'default weekly schedule + one date-override day-off',
  },
  {
    id: 'sched.resource.madrid-schedule',
    domain: 'scheduling',
    why: 'Mon-Fri 09:00-18:00 Europe/Madrid schedule for staff-madrid, so round-robin can alternate',
  },
  {
    id: 'sched.event-type.plain',
    domain: 'scheduling',
    why: 'no confirmation, single scheduling type',
  },
  {
    id: 'sched.event-type.requires-confirmation',
    domain: 'scheduling',
    why: 'requires_confirmation=true',
  },
  {
    id: 'sched.event-type.round-robin-two-resources',
    domain: 'scheduling',
    why: "scheduling_type='round_robin', two sched_event_type_resources rows",
  },
  {
    id: 'sched.event-type.custom-schedule',
    domain: 'scheduling',
    why: 'use_custom_schedule=true, own schedule_rules',
  },
  {
    id: 'sched.event-type.linked-to-service',
    domain: 'scheduling',
    why: 'product_id -> catalog.service.plain',
  },
  { id: 'sched.event-type.private', domain: 'scheduling', why: 'public=false' },
  {
    id: 'sched.event-type.room',
    domain: 'scheduling',
    why: 'sched_event_type_resources links it to sched.resource.room, so the room is bookable',
  },
  {
    id: 'sched.event-type.equipment',
    domain: 'scheduling',
    why: 'sched_event_type_resources links it to sched.resource.equipment, so the equipment is bookable',
  },
  {
    id: 'sched.event-type.stale-on-retired-service',
    domain: 'scheduling',
    why: 'active=true, product_id -> catalog.sellable.inactive (active=false) and a stale title — pairs 20261010130000_event_types_follow_catalog.sql, proves the backfill deactivates + renames it',
  },
  {
    id: 'sched.booking-product.unpaid',
    domain: 'scheduling',
    why: 'sched_booking_products row on sched.booking.accepted with no charging ticket line — visit.products[].paid=false (spec 2026-10-10-hub-catalog-service-unification Slice 4)',
  },
  {
    id: 'sched.booking-product.paid',
    domain: 'scheduling',
    why: 'sched_booking_products row charged by pos.ticket.product-on-event — visit.products[].paid=true',
  },
  {
    id: 'sched.closure.multi-day',
    domain: 'scheduling',
    why: 'two sched_closures rows sharing one group_id (tomorrow and the day after, 09:00–14:00 Lima) — the calendar band, "Reabrir todos (2 días)" (spec 147)',
  },
  { id: 'sched.kind.default', domain: 'scheduling', why: 'is_default=true' },
  { id: 'sched.kind.custom', domain: 'scheduling', why: 'org-defined non-default kind' },
  {
    id: 'sched.kind.none-personal',
    domain: 'scheduling',
    why: 'ABSENT: org.personal has zero sched_event_kinds rows (listEventKinds returns none and writes nothing)',
  },
  { id: 'sched.booking.accepted', domain: 'scheduling', why: "status='accepted'" },
  { id: 'sched.booking.pending', domain: 'scheduling', why: "status='pending'" },
  { id: 'sched.booking.cancelled', domain: 'scheduling', why: "status='cancelled'" },
  { id: 'sched.booking.rejected', domain: 'scheduling', why: "status='rejected'" },
  { id: 'sched.booking.completed', domain: 'scheduling', why: "status='completed'" },
  { id: 'sched.booking.no-show', domain: 'scheduling', why: "status='no_show'" },
  {
    id: 'sched.booking.series-3',
    domain: 'scheduling',
    why: 'three bookings sharing series_id, index 0-2',
  },
  {
    id: 'sched.booking.fully-linked',
    domain: 'scheduling',
    why: 'package_grant_id + payment_plan_id + invoice_id + crm_contact_id all set, with a live (reversed_at null) redemption of its own on that grant',
  },
  { id: 'sched.booking.rescheduled-from', domain: 'scheduling', why: 'rescheduled_from_id set' },
  {
    id: 'sched.booking.kind-null',
    domain: 'scheduling',
    why: 'kind_id null — resolves via event type/org default',
  },
  { id: 'sched.booking.public-link-source', domain: 'scheduling', why: "source='public_link'" },
  {
    id: 'sched.reconfirm.open-case',
    domain: 'scheduling',
    why: "open sched_reconfirm_cases row (closed_at null, agent_state 'none') on sched.booking.pending with a sent client reminder and a logged negation verdict — pairs 20261123120000_reconfirm_cases.sql, spec 139 'Por reconfirmar'",
  },
  { id: 'sched.link.expired', domain: 'scheduling', why: 'expires_at in the past' },
  { id: 'hr.employee.active', domain: 'scheduling', why: "status='active', linked resource" },
  { id: 'hr.employee.left', domain: 'scheduling', why: "status='left', left_on set" },
  { id: 'hr.leave.pending', domain: 'scheduling', why: "hr_leave_requests status='pending'" },
  { id: 'hr.leave.approved', domain: 'scheduling', why: "hr_leave_requests status='approved'" },
  { id: 'hr.leave.rejected', domain: 'scheduling', why: "hr_leave_requests status='rejected'" },
  { id: 'hr.leave.cancelled', domain: 'scheduling', why: "hr_leave_requests status='cancelled'" },
  { id: 'hr.holiday.manual', domain: 'scheduling', why: "hr_holidays source='manual'" },

  // ── Stock ─────────────────────────────────────────────────────────────
  { id: 'stock.warehouse.default', domain: 'stock', why: 'is_default=true' },
  { id: 'stock.warehouse.child', domain: 'stock', why: 'parent_id -> stock.warehouse.default' },
  { id: 'stock.warehouse.archived', domain: 'stock', why: 'archived_at set' },
  { id: 'stock.item.uom-conversion', domain: 'stock', why: 'box -> unit, units_per_stock_uom set' },
  {
    id: 'stock.item.recipe-with-optional-child',
    domain: 'stock',
    why: 'stk_item_components row with optional=true',
  },
  { id: 'stock.item.low-stock', domain: 'stock', why: 'bin qty below reorder_level' },
  { id: 'stock.item.archived', domain: 'stock', why: 'archived_at set (hidden from pickers)' },
  {
    id: 'stock.entry.receipt',
    domain: 'stock',
    why: 'first link in the receipt->issue->transfer->adjustment chain; metadata.purchaseId -> fin.purchase.diverged',
  },
  { id: 'stock.entry.issue', domain: 'stock', why: 'metadata.invoiceId set' },
  {
    id: 'stock.entry.issue-duplicate-invoice-id',
    domain: 'stock',
    why: 'case/space variant of the same invoiceId — the normalizing unique index must REJECT this insert',
  },
  { id: 'stock.entry.transfer', domain: 'stock', why: 'from_warehouse_id -> to_warehouse_id' },
  { id: 'stock.entry.adjustment', domain: 'stock', why: 'positive rate-bearing adjustment line' },
  {
    id: 'stock.count.draft',
    domain: 'stock',
    why: 'an unfinished physical count does not cover a stock movement',
  },
  {
    id: 'stock.count.line',
    domain: 'stock',
    why: 'one entered quantity on the draft count, not a checkpoint until lock',
  },
  { id: 'stock.entry.cancelled', domain: 'stock', why: "status='cancelled'" },
  {
    id: 'stock.correction.receipt-replace',
    domain: 'stock',
    why: 'immutable stk_corrections row linking a cancelled receipt to its replacement',
  },
  {
    id: 'stock.lock-policy.default',
    domain: 'stock',
    why: 'explicit org_lock_policy row equal to the default (month close only, spec 140 S1): the settings page is not empty on a fresh stack',
  },
  {
    id: 'stock.lock-event.refused',
    domain: 'stock',
    why: "org_lock_events 'refused' row for a receipt correction (spec 140 S1): the audit list has one entry on a fresh stack",
  },
  { id: 'stock.bin.zero', domain: 'stock', why: 'qty=0 after the chain nets out' },
  { id: 'stock.accrual.open', domain: 'stock', why: "status='open'" },
  {
    id: 'stock.accrual.realized',
    domain: 'stock',
    why: "status='realized', realized_entry_id set",
  },
  { id: 'stock.accrual.released', domain: 'stock', why: "status='released'" },
  {
    id: 'stock.work.job.done',
    domain: 'stock',
    why: 'Terminal stock recovery job never schedules fixture effects',
  },
  {
    id: 'stock.work.settled',
    domain: 'stock',
    why: 'Prospective release receipt linked to a done job and released reservation',
  },
  {
    id: 'stock.consumption.two-items',
    domain: 'stock',
    why: 'stk_consumption for catalog.product.consumption-2-items',
  },

  // ── Finances ──────────────────────────────────────────────────────────
  { id: 'fin.invoice.susii-paid', domain: 'finances', why: "provider='susii', status='paid'" },
  { id: 'fin.invoice.partial', domain: 'finances', why: "status='partial'" },
  { id: 'fin.invoice.pending', domain: 'finances', why: "status='pending'" },
  { id: 'fin.invoice.void', domain: 'finances', why: "status='void'" },
  {
    id: 'fin.invoice.sunat-sire-shadow',
    domain: 'finances',
    why: "provider='sunat-sire' twin of the susii-paid row, shadowed=true",
  },
  {
    id: 'fin.invoice.linked-from-booking',
    domain: 'finances',
    why: 'sched.booking.fully-linked.invoice_id target',
  },
  { id: 'fin.settings.fx-manual', domain: 'finances', why: "fx_mode='manual', fx_manual_rate set" },
  { id: 'fin.statement.queued', domain: 'finances', why: "personal org, status='queued'" },
  { id: 'fin.statement.parsing', domain: 'finances', why: "status='parsing'" },
  {
    id: 'fin.statement.done',
    domain: 'finances',
    why: "status='done', with transactions incl. a rejected row",
  },
  {
    id: 'fin.statement.failed',
    domain: 'finances',
    why: "status='failed', error_code/message set",
  },
  { id: 'fin.statement.undone', domain: 'finances', why: "status='undone'" },
  { id: 'fin.sync.stuck-running', domain: 'finances', why: "status='running', stale heartbeat_at" },
  {
    id: 'fin.purchase.closed-period',
    domain: 'finances',
    why: "fin_purchase_periods status='closed'",
  },
  { id: 'fin.purchase.diverged', domain: 'finances', why: "fin_purchases sync_state='diverged'" },
  {
    id: 'fin.costs.example-month',
    domain: 'finances',
    why: 'spec 214 worked example: March 2026 sales, Sundays without sales',
  },
  {
    id: 'fin.costs.example-materials',
    domain: 'finances',
    why: 'spec 214 worked example: March 2026 stock issues',
  },
  { id: 'fin.costs.rent', domain: 'finances', why: "fin_costs cadence='monthly', open end, fixed" },
  { id: 'fin.costs.salaries', domain: 'finances', why: 'fin_costs sensitive amount, open end' },
  { id: 'fin.costs.electricity', domain: 'finances', why: "fin_costs cadence='once', variable" },
  { id: 'fin.costs.water', domain: 'finances', why: "fin_costs cadence='once', variable" },
  { id: 'fin.costs.may-bill', domain: 'finances', why: 'spec 219 worked example: May 2026 bill' },
  {
    id: 'fin.settings.sales-source',
    domain: 'finances',
    why: 'fin_settings.sales_source: result sales from the till since May 2026',
  },
  { id: 'fin.costs.removed', domain: 'finances', why: 'fin_costs voided_at set, never counted' },

  // ── Attachments ───────────────────────────────────────────────────────
  {
    id: 'att.file.linked-3-objects',
    domain: 'attachments',
    why: 'attachment_links to a crm_contact, a booking and an invoice',
  },
  { id: 'att.link.trashed', domain: 'attachments', why: 'row exists only in attachment_trash' },
  {
    id: 'att.file.deleting-tombstone',
    domain: 'attachments',
    why: "attachment_file_state.state='deleting'",
  },
  { id: 'att.file.near-quota', domain: 'attachments', why: 'size_bytes just under orgQuotaBytes' },
  {
    id: 'att.link.orphan-object',
    domain: 'attachments',
    why: 'object_id matches no row in its object_type table',
  },

  // ── Jobs / brains ─────────────────────────────────────────────────────
  { id: 'jobs.bg.done', domain: 'jobs', why: "bg_jobs status='done'" },
  { id: 'jobs.bg.failed', domain: 'jobs', why: "bg_jobs status='failed'" },
  { id: 'jobs.bg.cancelled', domain: 'jobs', why: "bg_jobs status='cancelled'" },
  { id: 'jobs.fin-sync.succeeded', domain: 'jobs', why: "fin_sync_jobs status='succeeded'" },
  { id: 'brains.master', domain: 'jobs', why: "kind='master', include_all_sources=true" },
  { id: 'brains.focused', domain: 'jobs', why: "kind='focused'" },
  { id: 'brains.document.failed', domain: 'jobs', why: "brain_documents status='failed'" },
  { id: 'brains.source.degraded', domain: 'jobs', why: "knowledge_sources status='degraded'" },
  {
    id: 'brains.chunk.null-embedding',
    domain: 'jobs',
    why: 'knowledge_chunks row with embedding=null',
  },

  // ── Gateway (libsql) ──────────────────────────────────────────────────
  {
    id: 'gateway.server.business',
    domain: 'gateway',
    why: "org.business gets one server, auth_mode='none', never connected",
  },
  { id: 'gateway.agent.copilot', domain: 'gateway', why: 'archetype copilot' },
  { id: 'gateway.agent.brain', domain: 'gateway', why: 'archetype brain' },
  { id: 'gateway.agent.autonomous', domain: 'gateway', why: 'archetype autonomous' },
  {
    id: 'gateway.session.with-tasks',
    domain: 'gateway',
    why: 'one session_tasks board + ten chat_messages',
  },
  {
    id: 'gateway.session.without-tasks',
    domain: 'gateway',
    why: 'session with zero session_tasks rows',
  },
  { id: 'inbox.notification.global', domain: 'inbox', why: "scope='global', org_id null" },
  { id: 'inbox.notification.org', domain: 'inbox', why: "scope='org', org_id=ORG_BUSINESS" },
  {
    id: 'inbox.notification.role',
    domain: 'inbox',
    why: "scope='role', capability='pos:manage' — staff must NOT see this",
  },
  {
    id: 'inbox.notification.user',
    domain: 'inbox',
    why: "scope='user', profile_id=tenancy.user.staff only",
  },
  {
    id: 'inbox.notification.resolved',
    domain: 'inbox',
    why: 'resolved_at set — hidden from the default feed and badge',
  },
  {
    id: 'inbox.notification.read',
    domain: 'inbox',
    why: 'has an app_notification_reads row (read_at set) for tenancy.user.staff',
  },
  {
    id: 'release.app_release.qa',
    domain: 'release',
    why: '/changelog + the release-notes route tests need a readable release row',
  },
  // ── Doors / collection points (spec 041 S0) ─────────────────────────
  {
    id: 'doors.book-link.active',
    domain: 'doors',
    why: 'active booking link qa-door-book listed as a door of kind book (the scheduling seed has only an expired link)',
  },
  {
    id: 'doors.form.active',
    domain: 'doors',
    why: 'active form door qa-intake: 4 fields + required consent (S2 renders it)',
  },
  {
    id: 'doors.faq.mixed-entries',
    domain: 'doors',
    why: 'active FAQ door qa-faq with 2 approved + 1 draft entry (drafts never public, S5)',
  },
  {
    id: 'doors.offer.two-products',
    domain: 'doors',
    why: 'active offer door qa-offer over 2 catalog products + the qa-door-book link (S6)',
  },
  {
    id: 'doors.door.inactive',
    domain: 'doors',
    why: 'switched-off door qa-door-off: its public URL must 404',
  },
  {
    id: 'doors.contact.first-touch',
    domain: 'doors',
    why: 'contact created by the form door: first_touch names door:qa-intake (funnel "new contacts")',
  },
  {
    id: 'doors.submission.one',
    domain: 'doors',
    why: 'one consented form submission linked to the first-touch contact',
  },
  {
    id: 'doors.stats.three-days',
    domain: 'doors',
    why: 'three days of anonymous view/submission counters for the form door and booking link',
  },
  {
    id: 'doors.rate-limit.stale-window',
    domain: 'doors',
    why: 'public_rate_limits bucket at the 5-hit cap but with an expired window: the next qa-intake submit from that visitor resets it instead of answering 429',
  },
  {
    id: 'doors.api-key.revoked',
    domain: 'doors',
    why: 'revoked organization API key (spec 121 S1): Settings → Developers lists it with revoker and time; it never authenticates',
  },
  {
    id: 'doors.api-key.locks-revoked',
    domain: 'doors',
    why: 'revoked API key with the locks scope (spec 140 S4): the record-lock webhook must refuse it; Settings → Developers lists it with its scope badge',
  },
  {
    id: 'doors.record-lock.lifted',
    domain: 'doors',
    why: 'already-lifted external lock (spec 140 S4): proves lifted rows stay out of the active list and the unique indexes',
  },
  // ── Org entitlements (spec 043 S1) ───────────────────────────────────
  {
    id: 'entitlements.org.premium',
    domain: 'entitlements',
    why: 'main QA business org on the Premium plan (org_plans row; inert while ENTITLEMENTS_ENFORCED is off)',
  },
  {
    id: 'entitlements.org.base',
    domain: 'entitlements',
    why: 'modules-off QA org explicitly on Base: contrast for the gates S2+ add',
  },
] as const;

export function matrixById(): ReadonlyMap<string, MatrixEntry> {
  return new Map(MATRIX.map((entry) => [entry.id, entry]));
}
