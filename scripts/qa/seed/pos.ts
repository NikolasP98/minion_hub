/**
 * POS — settings, series, shifts, tickets/lines/payments, package
 * grants/redemptions, payment plans, client ledger, shadow emissions.
 */
import { matrixUuid, humanId } from './ids';
import { ORG_BUSINESS, ORG_IDENTITY_REQUIRED, userId } from './tenancy';
import {
  PRODUCT_SERVICE_PLAIN,
  PRODUCT_BUNDLE_TWO_SERVICES,
  PRODUCT_BUNDLE_CHILD_A,
  PRODUCT_BUNDLE_CHILD_B,
  PRODUCT_TRACKED,
  PRODUCT_RAW_MATERIAL_LINK,
  PRODUCT_ALIASES_AND_ZONE,
} from './catalog';
import { CONTACT_DNI_VERIFIED } from './crm';
import { ENTRY_TILL_RETURNED } from './finances';
import type { SeedContext } from './db';

export const SHIFT_OPEN = matrixUuid('pos.shift.open');
export const SHIFT_CLOSED_VARIANCE = matrixUuid('pos.shift.closed-variance');
export const SHIFT_IDENTITY_REQUIRED = matrixUuid('pos.shift.open', 'identity-required-org');

export const TICKET_SPLIT_TENDER = matrixUuid('pos.ticket.split-tender-with-change');
export const TICKET_CREDIT = matrixUuid('pos.ticket.credit-tender');
export const TICKET_VOIDED = matrixUuid('pos.ticket.voided');
export const TICKET_PENDING_SCHEDULING = matrixUuid('pos.ticket.service-pending-scheduling');
export const TICKET_BUNDLE_TWO_GRANTS = matrixUuid('pos.ticket.bundle-two-grants');
export const TICKET_IDENTITY_VIOLATION = matrixUuid(
  'pos.ticket.identity-required-violation-candidate',
);

export const GRANT_HALF_USED = matrixUuid('pos.grant.half-used');
export const GRANT_EXHAUSTED = matrixUuid('pos.grant.exhausted');
export const GRANT_EXPIRED = matrixUuid('pos.grant.expired');
export const GRANT_CANCELLED = matrixUuid('pos.grant.cancelled');

export const PLAN_OPEN = matrixUuid('pos.plan.open-2-of-3-paid');
export const PLAN_SETTLED = matrixUuid('pos.plan.settled');
export const PLAN_CANCELLED = matrixUuid('pos.plan.cancelled');

const PARTY_LEDGER_POSITIVE = matrixUuid('pos.ledger.topup', 'party');
const PARTY_LEDGER_ZERO = matrixUuid('pos.ledger.deposit', 'party');
const PARTY_LEDGER_NEGATIVE = matrixUuid('pos.ledger.redemption', 'party');
const GRANT_SOURCE_TICKET = matrixUuid('pos.grant.half-used', 'source-ticket');
const GRANT_SOURCE_LINE = matrixUuid('pos.grant.half-used', 'source-line');

async function ticket(
  ctx: SeedContext,
  opts: {
    matrixId: string;
    id: string;
    orgId: string;
    shiftId: string;
    partyId?: string | null;
    crmContactId?: string | null;
    subtotal: string;
    total: string;
    status?: 'submitted' | 'voided' | 'void';
    voided?: boolean;
    /** When it was sold and cancelled; now by default. The till itself only knows now. */
    submittedAt?: string;
    voidedAt?: string;
    stockEntryId?: string;
  },
) {
  const { sql, register, now } = ctx;
  const { submittedAt = now.toISOString(), voidedAt = now.toISOString() } = opts;
  await sql`
    insert into pos_tickets (id, org_id, human_id, shift_id, party_id, crm_contact_id, status, subtotal, total, created_by, submitted_at, voided_at, voided_by, stock_entry_id)
    values (
      ${opts.id}, ${opts.orgId}, ${humanId('TKT', opts.matrixId)}, ${opts.shiftId}, ${opts.partyId ?? null}, ${opts.crmContactId ?? null},
      ${opts.status ?? 'submitted'}, ${opts.subtotal}, ${opts.total}, ${userId('tenancy.user.owner')},
      ${submittedAt}, ${opts.voided ? voidedAt : null}, ${opts.voided ? userId('tenancy.user.owner') : null}, ${opts.stockEntryId ?? null}
    )
    on conflict (id) do update set status = excluded.status, voided_at = excluded.voided_at, crm_contact_id = excluded.crm_contact_id
  `;
  register(opts.matrixId, { table: 'pos_tickets', where: { id: opts.id } });
}

export async function seed(ctx: SeedContext): Promise<void> {
  const { sql, register, now } = ctx;
  const owner = userId('tenancy.user.owner');

  await sql`
    insert into pos_settings (org_id, methods, surcharges, emission, service_correction_window_hours)
    values (
      ${ORG_BUSINESS},
      ${sql.json([
        { id: 'cash', label: 'Efectivo', enabled: true, takesTendered: true },
        { id: 'card', label: 'Tarjeta', enabled: true, takesTendered: true },
        {
          id: 'credit',
          label: 'Crédito',
          enabled: true,
          takesTendered: false,
          documentDefault: '03',
        },
        { id: 'yape', label: 'Yape', enabled: true, takesTendered: false },
        { id: 'plin', label: 'Plin', enabled: true, takesTendered: false },
        { id: 'transfer', label: 'Transferencia', enabled: true, takesTendered: false },
      ])},
      ${sql.json({ card: { type: 'percent', amount: 3.5, label: 'Recargo tarjeta' } })},
      ${sql.json({ mode: 'shadow', docTypeDefault: '03' })},
      168
    )
    on conflict (org_id) do update set methods = excluded.methods, surcharges = excluded.surcharges, emission = excluded.emission,
      service_correction_window_hours = excluded.service_correction_window_hours
  `;
  register('pos.settings.business', { table: 'pos_settings', where: { org_id: ORG_BUSINESS } });

  await sql`
    insert into pos_series (id, org_id, doc_type, serie, next_number, environment, active)
    values
      (${matrixUuid('pos.series.beta-01')}, ${ORG_BUSINESS}, '01', 'B999', 1, 'beta', true),
      (${matrixUuid('pos.series.beta-03')}, ${ORG_BUSINESS}, '03', 'B999', 1, 'beta', true)
    on conflict (org_id, doc_type, serie) do update set environment = excluded.environment
  `;
  register('pos.series.beta-01', {
    table: 'pos_series',
    where: { org_id: ORG_BUSINESS, doc_type: '01' },
  });
  register('pos.series.beta-03', {
    table: 'pos_series',
    where: { org_id: ORG_BUSINESS, doc_type: '03' },
  });

  // A real POS session (another concurrent QA agent) may have since opened
  // its own shift for the same org, closing this fixture's in the process —
  // "pos_shifts_one_open_per_org" then rejects flipping ours back to 'open'.
  // Only force 'open' when no OTHER shift already holds that slot, so the
  // seed stays idempotent under concurrent stack usage instead of erroring.
  await sql`
    insert into pos_shifts (id, org_id, status, opened_by, opening_float, closed_by, closed_at, expected, counted)
    values
      (${SHIFT_OPEN}, ${ORG_BUSINESS}, 'open', ${owner}, ${sql.json({ cash: 200 })}, null, null, null, null),
      (${SHIFT_IDENTITY_REQUIRED}, ${ORG_IDENTITY_REQUIRED}, 'open', ${owner}, ${sql.json({ cash: 200 })}, null, null, null, null)
    on conflict (id) do update set status = case
      when exists (
        select 1 from pos_shifts other
        where other.org_id = excluded.org_id and other.status = 'open' and other.id <> excluded.id
      ) then pos_shifts.status
      else excluded.status
    end
  `;
  register('pos.shift.open', { table: 'pos_shifts', where: { id: SHIFT_OPEN } });

  // closed-variance is its own shift (can't also be "open") so it never collides with SHIFT_OPEN's uniqueness rule.
  await sql`
    insert into pos_shifts (id, org_id, status, opened_by, opening_float, closed_by, closed_at, expected, counted)
    values (
      ${SHIFT_CLOSED_VARIANCE}, ${ORG_BUSINESS}, 'closed', ${owner},
      ${sql.json({ cash: 200 })}, ${owner}, ${now.toISOString()},
      ${sql.json({ cash: 500 })}, ${sql.json({ cash: 480 })}
    )
    on conflict (id) do update set counted = excluded.counted
  `;
  register('pos.shift.closed-variance', {
    table: 'pos_shifts',
    where: { id: SHIFT_CLOSED_VARIANCE },
  });

  // ── Tickets ─────────────────────────────────────────────────────────
  await ticket(ctx, {
    matrixId: 'pos.ticket.split-tender-with-change',
    id: TICKET_SPLIT_TENDER,
    orgId: ORG_BUSINESS,
    shiftId: SHIFT_OPEN,
    subtotal: '100.00',
    total: '100.00',
  });
  await sql`
    insert into pos_ticket_lines (id, org_id, ticket_id, kind, fin_product_id, description, qty, unit_price, total, line_no)
    values (${matrixUuid('pos.ticket.split-tender-with-change', 'line')}, ${ORG_BUSINESS}, ${TICKET_SPLIT_TENDER}, 'product', ${PRODUCT_SERVICE_PLAIN}, 'QA Plain Service', 1, 100.00, 100.00, 0)
    on conflict (id) do nothing
  `;
  await sql`
    insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered)
    values
      (${matrixUuid('pos.ticket.split-tender-with-change', 'pay-card')}, ${ORG_BUSINESS}, ${TICKET_SPLIT_TENDER}, ${SHIFT_OPEN}, 'card', 60.00, 60.00),
      (${matrixUuid('pos.ticket.split-tender-with-change', 'pay-cash')}, ${ORG_BUSINESS}, ${TICKET_SPLIT_TENDER}, ${SHIFT_OPEN}, 'cash', 40.00, 50.00)
    on conflict (id) do nothing
  `;

  await ticket(ctx, {
    matrixId: 'pos.ticket.credit-tender',
    id: TICKET_CREDIT,
    orgId: ORG_BUSINESS,
    shiftId: SHIFT_OPEN,
    partyId: PARTY_LEDGER_NEGATIVE,
    subtotal: '80.00',
    total: '80.00',
  });
  await sql`
    insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered)
    values (${matrixUuid('pos.ticket.credit-tender', 'pay')}, ${ORG_BUSINESS}, ${TICKET_CREDIT}, ${SHIFT_OPEN}, 'credit', 80.00, null)
    on conflict (id) do nothing
  `;

  await ticket(ctx, {
    matrixId: 'pos.ticket.voided',
    id: TICKET_VOIDED,
    orgId: ORG_BUSINESS,
    shiftId: SHIFT_OPEN,
    subtotal: '50.00',
    total: '50.00',
    voided: true,
  });
  await sql`
    insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered)
    values (${matrixUuid('pos.ticket.voided', 'pay')}, ${ORG_BUSINESS}, ${TICKET_VOIDED}, ${SHIFT_OPEN}, 'cash', 50.00, 50.00)
    on conflict (id) do nothing
  `;

  await ticket(ctx, {
    matrixId: 'pos.ticket.service-pending-scheduling',
    id: TICKET_PENDING_SCHEDULING,
    orgId: ORG_BUSINESS,
    shiftId: SHIFT_OPEN,
    subtotal: '80.00',
    total: '80.00',
  });
  await sql`
    insert into pos_ticket_lines (id, org_id, ticket_id, kind, fin_product_id, booking_id, description, qty, unit_price, total, line_no)
    values (${matrixUuid('pos.ticket.service-pending-scheduling', 'line')}, ${ORG_BUSINESS}, ${TICKET_PENDING_SCHEDULING}, 'service', ${PRODUCT_SERVICE_PLAIN}, null, 'QA Plain Service (pending scheduling)', 1, 80.00, 80.00, 0)
    on conflict (id) do nothing
  `;
  await sql`
    insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered)
    values (${matrixUuid('pos.ticket.service-pending-scheduling', 'pay')}, ${ORG_BUSINESS}, ${TICKET_PENDING_SCHEDULING}, ${SHIFT_OPEN}, 'cash', 80.00, 80.00)
    on conflict (id) do nothing
  `;

  await ticket(ctx, {
    matrixId: 'pos.ticket.bundle-two-grants',
    id: TICKET_BUNDLE_TWO_GRANTS,
    orgId: ORG_BUSINESS,
    shiftId: SHIFT_OPEN,
    subtotal: '150.00',
    total: '150.00',
  });
  const bundleLineId = matrixUuid('pos.ticket.bundle-two-grants', 'line');
  await sql`
    insert into pos_ticket_lines (id, org_id, ticket_id, kind, fin_product_id, description, qty, unit_price, total, line_no)
    values (${bundleLineId}, ${ORG_BUSINESS}, ${TICKET_BUNDLE_TWO_GRANTS}, 'product', ${PRODUCT_BUNDLE_TWO_SERVICES}, 'QA Two-Service Bundle', 1, 150.00, 150.00, 0)
    on conflict (id) do nothing
  `;
  await sql`
    insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered)
    values (${matrixUuid('pos.ticket.bundle-two-grants', 'pay')}, ${ORG_BUSINESS}, ${TICKET_BUNDLE_TWO_GRANTS}, ${SHIFT_OPEN}, 'cash', 150.00, 150.00)
    on conflict (id) do nothing
  `;
  const grantA = matrixUuid('pos.ticket.bundle-two-grants', 'grant-a');
  const grantB = matrixUuid('pos.ticket.bundle-two-grants', 'grant-b');
  await sql`
    insert into pos_package_grants (id, org_id, crm_contact_id, source_ticket_id, source_line_id, package_product_id, service_product_id, sessions_total, unit_value, status)
    values
      (${grantA}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, ${TICKET_BUNDLE_TWO_GRANTS}, ${bundleLineId}, ${PRODUCT_BUNDLE_TWO_SERVICES}, ${PRODUCT_BUNDLE_CHILD_A}, 1, 75.00, 'active'),
      (${grantB}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, ${TICKET_BUNDLE_TWO_GRANTS}, ${bundleLineId}, ${PRODUCT_BUNDLE_TWO_SERVICES}, ${PRODUCT_BUNDLE_CHILD_B}, 1, 75.00, 'active')
    on conflict (id) do nothing
  `;

  await ticket(ctx, {
    matrixId: 'pos.ticket.identity-required-violation-candidate',
    id: TICKET_IDENTITY_VIOLATION,
    orgId: ORG_IDENTITY_REQUIRED,
    shiftId: SHIFT_IDENTITY_REQUIRED,
    subtotal: '50.00',
    total: '50.00',
  });
  await sql`
    insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered)
    values (${matrixUuid('pos.ticket.identity-required-violation-candidate', 'pay')}, ${ORG_IDENTITY_REQUIRED}, ${TICKET_IDENTITY_VIOLATION}, ${SHIFT_IDENTITY_REQUIRED}, 'cash', 50.00, 50.00)
    on conflict (id) do nothing
  `;

  // ── Package grants + redemptions ───────────────────────────────────
  await sql`
    insert into pos_tickets (id, org_id, human_id, shift_id, status, subtotal, total, created_by, submitted_at)
    values (${GRANT_SOURCE_TICKET}, ${ORG_BUSINESS}, ${humanId('TKT', 'pos.grant.source')}, ${SHIFT_OPEN}, 'submitted', '0.00', '0.00', ${owner}, ${now.toISOString()})
    on conflict (id) do nothing
  `;
  await sql`
    insert into pos_ticket_lines (id, org_id, ticket_id, kind, description, qty, unit_price, total, line_no)
    values (${GRANT_SOURCE_LINE}, ${ORG_BUSINESS}, ${GRANT_SOURCE_TICKET}, 'product', 'QA Grant Source Line', 1, 0, 0, 0)
    on conflict (id) do nothing
  `;
  await sql`
    insert into pos_package_grants (id, org_id, crm_contact_id, source_ticket_id, source_line_id, package_product_id, service_product_id, sessions_total, unit_value, status, expires_at, cancelled_at, cancelled_by)
    values
      (${GRANT_HALF_USED}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, ${GRANT_SOURCE_TICKET}, ${GRANT_SOURCE_LINE}, ${PRODUCT_BUNDLE_TWO_SERVICES}, ${PRODUCT_BUNDLE_CHILD_A}, 6, 20.00, 'active', null, null, null),
      (${GRANT_EXHAUSTED}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, ${GRANT_SOURCE_TICKET}, ${GRANT_SOURCE_LINE}, ${PRODUCT_BUNDLE_TWO_SERVICES}, ${PRODUCT_BUNDLE_CHILD_A}, 3, 20.00, 'active', null, null, null),
      (${GRANT_EXPIRED}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, ${GRANT_SOURCE_TICKET}, ${GRANT_SOURCE_LINE}, ${PRODUCT_BUNDLE_TWO_SERVICES}, ${PRODUCT_BUNDLE_CHILD_A}, 4, 20.00, 'active', '2020-01-01', null, null),
      (${GRANT_CANCELLED}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, ${GRANT_SOURCE_TICKET}, ${GRANT_SOURCE_LINE}, ${PRODUCT_BUNDLE_TWO_SERVICES}, ${PRODUCT_BUNDLE_CHILD_A}, 5, 20.00, 'cancelled', null, ${now.toISOString()}, ${owner})
    on conflict (id) do update set status = excluded.status
  `;
  register('pos.grant.half-used', { table: 'pos_package_grants', where: { id: GRANT_HALF_USED } });
  register('pos.grant.exhausted', { table: 'pos_package_grants', where: { id: GRANT_EXHAUSTED } });
  register('pos.grant.expired', { table: 'pos_package_grants', where: { id: GRANT_EXPIRED } });
  register('pos.grant.cancelled', { table: 'pos_package_grants', where: { id: GRANT_CANCELLED } });

  const halfUsedBookings = [
    'sched.booking.accepted',
    'sched.booking.pending',
    'sched.booking.completed',
  ];
  const exhaustedBookings = [
    'sched.booking.rejected',
    'sched.booking.no-show',
    'sched.booking.series-3',
  ];
  const reversedRedemptionId = matrixUuid('pos.redemption.reversed');
  // `do update set reversed_at = null` (not `do nothing`) — these rows must
  // stay LIVE on every re-seed. `do nothing` let a real UI redeem/reverse
  // probe against this fixture (grant-redeem guard testing) permanently
  // flip one to reversed, silently breaking the "half-used = 3 of 6"
  // invariant for every later re-seed on the same stack.
  for (const bookingMatrixId of halfUsedBookings) {
    await sql`
      insert into pos_package_redemptions (id, org_id, grant_id, booking_id, redeemed_by)
      values (${matrixUuid('pos.grant.half-used', bookingMatrixId)}, ${ORG_BUSINESS}, ${GRANT_HALF_USED}, ${matrixUuid(bookingMatrixId)}, ${owner})
      on conflict (id) do update set reversed_at = null, reversed_by = null, reversal_reason = null
    `;
  }
  // sched.booking.fully-linked carries GRANT_HALF_USED as its package_grant_id
  // (spec §4) — it needs a live redemption of its own, drawn from that grant,
  // so cancelling the booking has a redemption to reverse.
  await sql`
    insert into pos_package_redemptions (id, org_id, grant_id, booking_id, redeemed_by)
    values (${matrixUuid('pos.grant.half-used', 'sched.booking.fully-linked')}, ${ORG_BUSINESS}, ${GRANT_HALF_USED}, ${matrixUuid('sched.booking.fully-linked')}, ${owner})
    on conflict (id) do update set reversed_at = null, reversed_by = null, reversal_reason = null
  `;
  for (const bookingMatrixId of exhaustedBookings) {
    await sql`
      insert into pos_package_redemptions (id, org_id, grant_id, booking_id, redeemed_by)
      values (${matrixUuid('pos.grant.exhausted', bookingMatrixId)}, ${ORG_BUSINESS}, ${GRANT_EXHAUSTED}, ${matrixUuid(bookingMatrixId)}, ${owner})
      on conflict (id) do update set reversed_at = null, reversed_by = null, reversal_reason = null
    `;
  }
  await sql`
    insert into pos_package_redemptions (id, org_id, grant_id, booking_id, redeemed_by, reversed_at, reversed_by, reversal_reason)
    values (${reversedRedemptionId}, ${ORG_BUSINESS}, ${GRANT_HALF_USED}, ${matrixUuid('sched.booking.rescheduled-from')}, ${owner}, ${now.toISOString()}, ${owner}, 'QA: client cancelled')
    on conflict (id) do update set reversed_at = excluded.reversed_at
  `;
  register('pos.redemption.reversed', {
    table: 'pos_package_redemptions',
    where: { id: reversedRedemptionId },
  });

  // ── Payment plans ───────────────────────────────────────────────────
  await sql`
    insert into pos_payment_plans (id, org_id, crm_contact_id, title, total_amount, status, product_id, due_schedule, created_by, settled_at, cancelled_at, cancelled_by)
    values
      (${PLAN_OPEN}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, 'QA Plan 2-of-3', 300.00, 'open', ${PRODUCT_SERVICE_PLAIN}, ${sql.json(
        [
          { dueOn: '2026-01-01', amount: 100 },
          { dueOn: '2026-02-01', amount: 100 },
          { dueOn: '2026-03-01', amount: 100 },
        ],
      )}, ${owner}, null, null, null),
      (${PLAN_SETTLED}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, 'QA Plan Settled', 200.00, 'settled', ${PRODUCT_SERVICE_PLAIN}, null, ${owner}, ${now.toISOString()}, null, null),
      (${PLAN_CANCELLED}, ${ORG_BUSINESS}, ${CONTACT_DNI_VERIFIED}, 'QA Plan Cancelled', 250.00, 'cancelled', ${PRODUCT_SERVICE_PLAIN}, null, ${owner}, null, ${now.toISOString()}, ${owner})
    on conflict (id) do update set status = excluded.status
  `;
  register('pos.plan.open-2-of-3-paid', { table: 'pos_payment_plans', where: { id: PLAN_OPEN } });
  register('pos.plan.settled', { table: 'pos_payment_plans', where: { id: PLAN_SETTLED } });
  register('pos.plan.cancelled', { table: 'pos_payment_plans', where: { id: PLAN_CANCELLED } });

  for (const salt of ['instalment-1', 'instalment-2']) {
    const instalmentTicket = matrixUuid('pos.plan.open-2-of-3-paid', salt);
    await sql`
      insert into pos_tickets (id, org_id, human_id, shift_id, status, subtotal, total, created_by, submitted_at)
      values (${instalmentTicket}, ${ORG_BUSINESS}, ${humanId('TKT', `pos.plan.open-2-of-3-paid.${salt}`)}, ${SHIFT_OPEN}, 'submitted', '100.00', '100.00', ${owner}, ${now.toISOString()})
      on conflict (id) do nothing
    `;
    await sql`
      insert into pos_ticket_lines (id, org_id, ticket_id, kind, description, qty, unit_price, total, plan_id, line_no)
      values (${matrixUuid('pos.plan.open-2-of-3-paid', `${salt}-line`)}, ${ORG_BUSINESS}, ${instalmentTicket}, 'custom', 'QA Instalment', 1, 100.00, 100.00, ${PLAN_OPEN}, 0)
      on conflict (id) do nothing
    `;
    await sql`
      insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered)
      values (${matrixUuid('pos.plan.open-2-of-3-paid', `${salt}-pay`)}, ${ORG_BUSINESS}, ${instalmentTicket}, ${SHIFT_OPEN}, 'cash', 100.00, 100.00)
      on conflict (id) do nothing
    `;
  }

  // ── Client ledger — three parties, balances positive/zero/negative ─
  await sql`
    insert into parties (id, org_id, type, name)
    values
      (${PARTY_LEDGER_POSITIVE}, ${ORG_BUSINESS}, 'person', 'QA Ledger Party (positive)'),
      (${PARTY_LEDGER_ZERO}, ${ORG_BUSINESS}, 'person', 'QA Ledger Party (zero)'),
      (${PARTY_LEDGER_NEGATIVE}, ${ORG_BUSINESS}, 'person', 'QA Ledger Party (negative)')
    on conflict (id) do nothing
  `;
  const topupId = matrixUuid('pos.ledger.topup');
  const depositId = matrixUuid('pos.ledger.deposit');
  const redemptionId = matrixUuid('pos.ledger.redemption');
  const refundId = matrixUuid('pos.ledger.refund');
  const adjustmentId = matrixUuid('pos.ledger.adjustment');
  await sql`
    insert into pos_client_ledger (id, org_id, party_id, kind, amount, note, created_by)
    values
      (${topupId}, ${ORG_BUSINESS}, ${PARTY_LEDGER_POSITIVE}, 'topup', 100.00, 'QA topup', ${owner}),
      (${depositId}, ${ORG_BUSINESS}, ${PARTY_LEDGER_ZERO}, 'deposit', 50.00, 'QA deposit', ${owner}),
      (${redemptionId}, ${ORG_BUSINESS}, ${PARTY_LEDGER_ZERO}, 'redemption', -50.00, 'QA redemption (nets to zero)', ${owner}),
      (${refundId}, ${ORG_BUSINESS}, ${PARTY_LEDGER_NEGATIVE}, 'refund', -30.00, 'QA refund', ${owner}),
      (${adjustmentId}, ${ORG_BUSINESS}, ${PARTY_LEDGER_NEGATIVE}, 'adjustment', -10.00, 'QA adjustment', ${owner})
    on conflict (id) do nothing
  `;
  register('pos.ledger.topup', { table: 'pos_client_ledger', where: { id: topupId } });
  register('pos.ledger.deposit', { table: 'pos_client_ledger', where: { id: depositId } });
  register('pos.ledger.redemption', { table: 'pos_client_ledger', where: { id: redemptionId } });
  register('pos.ledger.refund', { table: 'pos_client_ledger', where: { id: refundId } });
  register('pos.ledger.adjustment', { table: 'pos_client_ledger', where: { id: adjustmentId } });

  // ── Shadow emissions ─────────────────────────────────────────────────
  const emissionAccepted = matrixUuid('pos.emission.accepted');
  const emissionRejected = matrixUuid('pos.emission.rejected');
  const emissionError = matrixUuid('pos.emission.error');
  await sql`
    insert into pos_emissions (id, org_id, ticket_id, doc_type, serie, correlativo, environment, status, response_code, response_description)
    values
      (${emissionAccepted}, ${ORG_BUSINESS}, ${TICKET_PENDING_SCHEDULING}, '03', 'B999', 1, 'beta', 'accepted', '0', 'La Factura numero B999-1 ha sido aceptada'),
      (${emissionRejected}, ${ORG_BUSINESS}, ${TICKET_SPLIT_TENDER}, '03', 'B999', 2, 'beta', 'rejected', '2335', 'QA: rejected by SUNAT'),
      (${emissionError}, ${ORG_BUSINESS}, ${TICKET_VOIDED}, '03', 'B999', 3, 'beta', 'error', null, 'QA: connector error')
    on conflict (org_id, doc_type, serie, correlativo) do update set status = excluded.status
  `;
  register('pos.emission.accepted', { table: 'pos_emissions', where: { id: emissionAccepted } });
  register('pos.emission.rejected', { table: 'pos_emissions', where: { id: emissionRejected } });
  register('pos.emission.error', { table: 'pos_emissions', where: { id: emissionError } });

  // ── Products on an event (spec 2026-10-10-hub-catalog-service-unification
  // §Slice 4) — pairs migration 20261010140000_sched_booking_products.sql.
  // "Paid" is a non-void ticket line with booking_id = the anchor and that
  // same product_id; "unpaid" has no such line. Anchor: sched.booking.accepted
  // (scheduling.ts, which runs before this module — a pure id, not a row read).
  const bookingProductsAnchor = matrixUuid('sched.booking.accepted');
  const bookingProductUnpaidId = matrixUuid('sched.booking-product.unpaid');
  const bookingProductPaidId = matrixUuid('sched.booking-product.paid');
  await sql`
    insert into sched_booking_products (id, org_id, booking_id, product_id, qty)
    values
      (${bookingProductUnpaidId}, ${ORG_BUSINESS}, ${bookingProductsAnchor}, ${PRODUCT_TRACKED}, 1),
      (${bookingProductPaidId}, ${ORG_BUSINESS}, ${bookingProductsAnchor}, ${PRODUCT_RAW_MATERIAL_LINK}, 2)
    on conflict (booking_id, product_id) do update set qty = excluded.qty
  `;
  register('sched.booking-product.unpaid', {
    table: 'sched_booking_products',
    where: { id: bookingProductUnpaidId },
  });
  register('sched.booking-product.paid', {
    table: 'sched_booking_products',
    where: { id: bookingProductPaidId },
  });

  const ticketProductOnEventId = matrixUuid('pos.ticket.product-on-event');
  await ticket(ctx, {
    matrixId: 'pos.ticket.product-on-event',
    id: ticketProductOnEventId,
    orgId: ORG_BUSINESS,
    shiftId: SHIFT_OPEN,
    subtotal: '40.00',
    total: '40.00',
  });
  await sql`
    insert into pos_ticket_lines (id, org_id, ticket_id, kind, fin_product_id, booking_id, description, qty, unit_price, total, line_no)
    values (${matrixUuid('pos.ticket.product-on-event', 'line')}, ${ORG_BUSINESS}, ${ticketProductOnEventId}, 'product', ${PRODUCT_RAW_MATERIAL_LINK}, ${bookingProductsAnchor}, 'QA Raw-Material-Linked Product (event product, paid)', 2, 20.00, 40.00, 0)
    on conflict (id) do nothing
  `;
  await sql`
    insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered)
    values (${matrixUuid('pos.ticket.product-on-event', 'pay')}, ${ORG_BUSINESS}, ${ticketProductOnEventId}, ${SHIFT_OPEN}, 'cash', 40.00, 40.00)
    on conflict (id) do nothing
  `;

  // ── Next offers (spec 041 S3): C1-C3 bought P1+P2, X bought only P1, and a
  // voided ticket holds P3 so the void-excluded rule is observable. Contacts
  // are plain (no party): tickets link through crm_contact_id.
  const offerContacts = [
    ['pos.next-offers.contact-x', 'QA Offers Contact X'],
    ['pos.next-offers.contact-c1', 'QA Offers Contact C1'],
    ['pos.next-offers.contact-c2', 'QA Offers Contact C2'],
    ['pos.next-offers.contact-c3', 'QA Offers Contact C3'],
  ] as const;
  for (const [mid, name] of offerContacts) {
    await sql`
      insert into crm_contacts (id, org_id, human_id, display_name, owner_id, source)
      values (${matrixUuid(mid)}, ${ORG_BUSINESS}, ${humanId('CONT', mid)}, ${name}, ${owner}, 'manual')
      on conflict (id) do update set display_name = excluded.display_name
    `;
  }
  register('pos.next-offers.contact-x', {
    table: 'crm_contacts',
    where: { id: matrixUuid('pos.next-offers.contact-x') },
  });
  const offerTickets: Array<[string, string, string[]]> = [
    ['pos.next-offers.ticket-x', 'pos.next-offers.contact-x', [PRODUCT_SERVICE_PLAIN]],
    [
      'pos.next-offers.ticket-c1',
      'pos.next-offers.contact-c1',
      [PRODUCT_SERVICE_PLAIN, PRODUCT_TRACKED],
    ],
    [
      'pos.next-offers.ticket-c2',
      'pos.next-offers.contact-c2',
      [PRODUCT_SERVICE_PLAIN, PRODUCT_TRACKED],
    ],
    [
      'pos.next-offers.ticket-c3',
      'pos.next-offers.contact-c3',
      [PRODUCT_SERVICE_PLAIN, PRODUCT_TRACKED],
    ],
    ['pos.next-offers.ticket-void', 'pos.next-offers.contact-c1', [PRODUCT_ALIASES_AND_ZONE]],
  ];
  for (const [mid, contactMid, products] of offerTickets) {
    const voided = mid.endsWith('-void');
    await ticket(ctx, {
      matrixId: mid,
      id: matrixUuid(mid),
      orgId: ORG_BUSINESS,
      shiftId: SHIFT_OPEN,
      crmContactId: matrixUuid(contactMid),
      subtotal: '10.00',
      total: '10.00',
      status: voided ? 'voided' : 'submitted',
      voided,
    });
    for (const [i, productId] of products.entries()) {
      await sql`
        insert into pos_ticket_lines (id, org_id, ticket_id, kind, fin_product_id, booking_id, description, qty, unit_price, total, line_no)
        values (${matrixUuid(mid, 'line-' + i)}, ${ORG_BUSINESS}, ${matrixUuid(mid)}, 'service', ${productId}, null, 'QA next offers line', 1, 10.00, 10.00, ${i})
        on conflict (id) do nothing
      `;
    }
  }

  // ── Worked example of meta spec 219, as it is after the cancellation: 590, 472 and 118 sold on
  // 12 May 2026; on 14 May the last one is cancelled. The materials are in finances.ts.
  for (const [key, total] of [
    ['590', '590.00'],
    ['472', '472.00'],
    ['cancelled', '118.00'],
  ] as const) {
    const mid = `pos.till-result.${key}`;
    const cancelled = key === 'cancelled';
    const submittedAt = '2026-05-12T12:00:00-05:00';
    await ticket(ctx, {
      matrixId: mid,
      id: matrixUuid(mid),
      orgId: ORG_BUSINESS,
      shiftId: SHIFT_CLOSED_VARIANCE,
      subtotal: total,
      total,
      status: cancelled ? 'void' : 'submitted',
      voided: cancelled,
      submittedAt,
      voidedAt: '2026-05-14T12:00:00-05:00',
      stockEntryId: cancelled ? ENTRY_TILL_RETURNED : undefined,
    });
    await sql`
      insert into pos_payments (id, org_id, ticket_id, shift_id, method, amount, tendered, paid_at)
      values (${matrixUuid(mid, 'pay')}, ${ORG_BUSINESS}, ${matrixUuid(mid)}, ${SHIFT_CLOSED_VARIANCE}, 'cash', ${total}, ${total}, ${submittedAt})
      on conflict (id) do nothing
    `;
  }
}
