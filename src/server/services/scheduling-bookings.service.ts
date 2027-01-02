import {
  assertSimulatedRegistrationContactAccess,
  assertSimulatedRegistrationPartyAccess,
} from '$server/auth/simulated-record-scope';
import {
  and,
  eq,
  ne,
  inArray,
  notInArray,
  or,
  gt,
  gte,
  isNull,
  isNotNull,
  lte,
  asc,
  desc,
  sql,
  getTableColumns,
} from 'drizzle-orm';
import { getTagLinks, getContactTagsBulk } from './tag-links.service';
import { mergeTags } from '$lib/tags/inherit';
import type { CalTag } from '$lib/components/scheduling/calendar/types';
import type {
  BookingVisit,
  VisitMember,
  VisitReference,
  VisitProductLine,
} from '$lib/components/scheduling/visit';
import { withOrgCore } from '$server/db/with-org-core';
import { appModules } from '$server/db/pg-modules-schema';
import { StaleWriteError, staleGuard } from './errors';
import { maskPii } from '$lib/pii';
import type { CoreTx } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  schedResources,
  schedSchedules,
  schedAvailability,
  schedEventTypes,
  schedEventTypeResources,
  schedBookings,
  schedBookingStatusLog,
  schedBookingProducts,
} from '$server/db/pg-scheduling-schema';
import { crmContacts, tagLinks } from '$server/db/pg-crm-schema';
import { profiles } from '@minion-stack/db/pg';
import type {
  SchedBooking,
  SchedBookingStatusLog,
  SchedEventType,
  SchedResource,
} from '$server/db/pg-scheduling-schema';
import {
  schedReconfirmCases,
  schedReconfirmEvents,
  schedReminders,
} from '$server/db/pg-reminders-schema';
import {
  posEmissions,
  posPackageRedemptions,
  posPayments,
  posPaymentPlans,
  posTickets,
  posTicketLines,
  type PosTicketLine,
} from '$server/db/pg-pos-schema';
import { parties } from '$server/db/pg-party-schema';
import { finInvoices, finProducts } from '$server/db/pg-finance-schema';
import { salesOrders } from '$server/db/pg-sales-schema';
import { stkAccruals, stkCorrections } from '$server/db/pg-schema/stock';
import { computeSlots, intervalsOverlap } from '$server/scheduling/slots';
import {
  checkAgendaPlacement,
  timeChanged,
  type ClosureConfirmation,
} from '$server/scheduling/booking-closures';
import type { ResourceAvailability, BusyInterval } from '$server/scheduling/slots';
import { serviceRulesOf } from './scheduling-slots.service';
import { getCaseForBooking } from './reconfirm.service';
import type { ReconfirmCaseView } from './reconfirm.service';
import { loadDayOffOverrides } from './hr.service';
import { applyDayOffOverrides, localDateSpan } from '$server/scheduling/day-off';
import { zonedDateKey } from '$server/scheduling/tz';
import { assertOrgEventKind, catalogPrice } from './scheduling.service';
import { putCustomPropertyValueInTx } from './custom-properties.service';
import { emitHubEvent } from '$server/events/emit';
import {
  accrueConsumption,
  accrualSummaryForSources,
  planBookingReservationInTx,
  planBookingAccrualSnapshotInTx,
  releaseAccruals,
  replaceOpenBookingReservationInTx,
  type AccrualLineInput,
  type AccrualSourceSummary,
} from './stock-accruals.service';
import { isModuleEnabled } from './modules.service';
import {
  findEntryBySourceInTx,
  lockStockWrite,
  StockError,
  type StockWriteGuard,
} from './stock.service';
import {
  flagBookingShortageInTx,
  openShortageOf,
  plainQty,
  publicShortageItems,
  readBookingStockMarksInTx,
  withoutStockMarks,
  type ShortageItem,
} from './stock-shortage';
import { lineIssuedAtSaleInTx } from './pos.service';
import {
  chargingSaleInTx,
  sameClientInTx,
  saleOwnsStockOf,
  writeSaleMarkInTx,
  type SaleStockMark,
} from './pos/sale-appointments';
import { resolveWalletIdentity, walletOwnedPredicate } from './pos/wallet-identity';
import { PosError } from './pos/errors';
import { unlinkedServiceChargesInTx } from './pos/unlinked-charge';
import { isUniqueViolation } from './pos/db-errors';
import {
  DuplicateVisitProductError,
  moveVisitProductsInTx,
  productPayersInTx,
} from './scheduling-visit-products';
import { checkedTicket, checkedPayment } from './pos/read-money';
import { storedMoneyMinor, storedMinorNumber, requirePosCurrency } from './pos/money';
import { getPosCurrencyInTx } from './pos/settings';
import { paymentArrived } from './pos/never-arrived';
import { minorToDecimal } from '$lib/money/decimal';
import { reportStoredMoneyFailure } from './pos/telemetry';
import { recordAuditInTx, type FieldChange } from './activity.service';
import { admitStockWorkInTx } from './stock-work-intents.service';
import {
  getGrant,
  redeemSessionInTx,
  reverseRedemptionInTx,
  type GrantView,
} from './pos-packages.service';
import { getPlan, type PlanDetail } from './pos-accounts.service';
import { ensureCrmContact } from './crm-contact-ensure';
import type { Attribution } from '$lib/doors/attribution';
import { grantToday } from './pos-accounts.logic';
import { getFinSettings } from './finance.service';
import type { Actor } from './pos/actor';
import {
  BOOKING_MIDNIGHT_REASON,
  CLOCK_SOURCE_STATUSES,
  isLiveBookingStatus,
  LIVE_BOOKING_STATUSES,
  RETIRED_SERVICE_STATUS,
  TO_CLOSE,
} from '$lib/components/scheduling/booking-lifecycle';

const MS_PER_MIN = 60_000;
export const ACTIVE_STATUSES = LIVE_BOOKING_STATUSES;

export class SlotUnavailableError extends Error {
  /** `resource_not_assigned`: a forced/preferred resource is not an assignee of
   *  the event type — a picker/data mismatch, not a taken slot. */
  constructor(
    public readonly reason: 'slot_unavailable' | 'resource_not_assigned' = 'slot_unavailable',
  ) {
    super(
      reason === 'resource_not_assigned'
        ? 'resource not assigned to this service'
        : 'slot no longer available',
    );
    this.name = 'SlotUnavailableError';
  }
}

/** One booking a reschedule would land on top of. */
export interface BookingConflict {
  id: string;
  title: string | null;
  /** ISO instants — the wire shape; the UI formats them in the viewer's locale. */
  start: string;
  end: string;
  resourceId: string;
}

/** Thrown by `rescheduleBooking` when the target resource/time clashes with
 *  another booking (buffer-padded). `message` names the first clashing time (kept
 *  verbatim for older clients / toasts); `conflicts` carries EVERY clash so the
 *  calendar can name them in a dialog and offer "Move anyway". */
export class BookingConflictError extends Error {
  constructor(
    message: string,
    public readonly conflicts: BookingConflict[] = [],
  ) {
    super(message);
    this.name = 'BookingConflictError';
  }
}

// Re-derive availability + busy inline (same txn) so booking creation never
// nests a withOrgCore transaction. Mirrors scheduling-slots.service helpers.
async function loadAvailability(
  tx: CoreTx,
  orgId: string,
  resourceIds: string[],
): Promise<ResourceAvailability[]> {
  if (!resourceIds.length) return [];
  const scheds = await tx
    .select()
    .from(schedSchedules)
    .where(and(eq(schedSchedules.orgId, orgId), inArray(schedSchedules.resourceId, resourceIds)))
    .orderBy(asc(schedSchedules.createdAt));
  if (!scheds.length) return [];
  // One default schedule per resource (the earliest); ignore extras for v1.
  const byResource = new Map<string, (typeof scheds)[number]>();
  for (const s of scheds) if (!byResource.has(s.resourceId)) byResource.set(s.resourceId, s);
  const scheduleIds = [...byResource.values()].map((s) => s.id);
  const rules = await tx
    .select()
    .from(schedAvailability)
    .where(inArray(schedAvailability.scheduleId, scheduleIds));
  const rulesBySched = new Map<string, typeof rules>();
  for (const r of rules) {
    const list = rulesBySched.get(r.scheduleId) ?? [];
    list.push(r);
    rulesBySched.set(r.scheduleId, list);
  }
  const out: ResourceAvailability[] = [];
  for (const [resourceId, s] of byResource) {
    out.push({
      resourceId,
      timezone: s.timezone,
      rules: (rulesBySched.get(s.id) ?? []).map((r) => ({
        days: r.days,
        startTime: r.startTime,
        endTime: r.endTime,
        date: r.date,
      })),
    });
  }
  return out;
}

async function loadBusyInTx(
  tx: CoreTx,
  orgId: string,
  resourceIds: string[],
  from: Date,
  to: Date,
  excludeIds: string[] = [],
): Promise<BusyInterval[]> {
  if (!resourceIds.length) return [];
  const rows = await tx
    .select({
      resourceId: schedBookings.resourceId,
      start: schedBookings.startTime,
      end: schedBookings.endTime,
    })
    .from(schedBookings)
    .where(
      and(
        eq(schedBookings.orgId, orgId),
        inArray(schedBookings.resourceId, resourceIds),
        inArray(schedBookings.status, [...ACTIVE_STATUSES]),
        lte(schedBookings.startTime, to),
        gte(schedBookings.endTime, from),
        excludeIds.length ? notInArray(schedBookings.id, excludeIds) : undefined,
      ),
    );
  return rows.map((r) => ({ resourceId: r.resourceId, start: r.start, end: r.end }));
}

/**
 * The one exclusion every calendar writer takes before it reads a resource's free time, so
 * two writers to one resource run one after the other and the second sees the first's row.
 * Transaction-scoped advisory locks (no row lock, so no clash with foreign-key checks), one
 * per resource in ascending id order so overlapping sets never deadlock. Callers take their
 * booking-row locks first. Relies on READ COMMITTED: the read after the lock sees the commit.
 */
export async function lockResourcesForWrite(
  tx: CoreTx,
  orgId: string,
  resourceIds: readonly string[],
): Promise<void> {
  const org = orgId.toLowerCase();
  for (const id of [...new Set(resourceIds.map((r) => r.toLowerCase()))].sort())
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`minion:sched-resource-write:v1:${org}:${id}`}::text, 0))`,
    );
}

// Only POS and stock may stamp or clear these keys: the completion decision trusts them.
function editableBookingMetadata(metadata: Record<string, unknown> = {}): Record<string, unknown> {
  const editable = { ...metadata };
  delete editable.issuedAtSale;
  delete editable.issuedTwice;
  return withoutStockMarks({ metadata: editable }).metadata;
}

export interface CreateBookingInput extends ClosureConfirmation {
  eventTypeId: string;
  start: Date;
  attendeeName?: string | null;
  attendeeEmail?: string | null;
  attendeePhone?: string | null;
  notes?: string | null;
  /** Optional CRM contact reference; validation and fallback follow strictContactReference. */
  crmContactId?: string | null;
  /** Reject nonexistent, foreign or deleted explicit contacts instead of falling
   *  back to phone/email. Assistant callers opt in; shared UI retains its fallback. */
  strictContactReference?: boolean;
  /** Party-spine pick (CustomerPicker). Resolves to the party's CRM contact when
   *  no crmContactId is given; a party without a contact falls back to phone/email. */
  partyId?: string | null;
  source?: 'public_link' | 'internal' | 'import';
  /** Public-link attribution; written to the contact only when this booking creates it. */
  firstTouch?: Attribution | null;
  /** Prefer this resource if it's free for the slot. */
  preferredResourceId?: string | null;
  /** Idempotency / reschedule ref. Generated when absent. */
  uid?: string;
  /** Validate against slots aligned to the original availability window. */
  alignSlotStarts?: boolean;
  /** Internal staff bookings bypass min-notice + rolling-period (still respect conflicts). */
  bypassRules?: boolean;
  /** Front-desk walk-in: narrow candidates to exactly this resource before slot
   *  computation. If it has no matching free slot at `start` → SlotUnavailableError
   *  (never silently reassigned to another assignee). */
  forceResourceId?: string;
  /** Requires `forceResourceId`. Skips slot computation entirely and books at
   *  `input.start` verbatim once the event type + forced resource are validated. */
  overrideConflicts?: boolean;
  now?: Date;
  /** Adjusted stock-consumption lines from the booking modal (consumption uom).
   *  Absent → defaults accrue from the product's stk_consumption mapping. */
  consumption?: AccrualLineInput[] | null;
  /** This booking's own event kind (spec §1/§2.1). Validated as an org kind
   *  when set; absent/null leaves the booking resolving to the event type's
   *  kind (then the org default) at read time. */
  kindId?: string | null;
  /** Draw one session from this package grant (pos_package_grants.id) INSIDE the
   *  booking transaction — the booking and the redemption commit together or not
   *  at all. Surfaces PosError `package_exhausted` / `package_expired`. §3.2. */
  packageGrantId?: string | null;
  /** The instalment plan funding this event (pos_payment_plans.id). §3.4. */
  paymentPlanId?: string | null;
  /** Client-visible note — `notes` stays internal (§4.1 shows both). */
  clientNote?: string | null;
  /** Display title; defaults to the event type's title. */
  title?: string | null;
  /** Free-form facts (e.g. `followUpOf` for a checkup that follows a paid treatment). */
  metadata?: Record<string, unknown>;
  /** Who is acting. Stamped on the redemption and on the status-log row. */
  actor?: Actor;
  /** Agent route only: a repeat of a booking that already exists (same contact, else
   *  phone; same service and start) returns that booking instead of booking again. The
   *  model re-calls a timed-out tool with a new call id, so the request itself is the key.
   *  Notes are not compared (a retry usually rewords them) and are never rewritten. */
  replayDuplicate?: boolean;
}

function createClosureConfirmation(
  input: Pick<
    CreateBookingInput,
    'source' | 'strictContactReference' | 'replayDuplicate' | 'confirmedClosureIds'
  >,
): ClosureConfirmation | undefined {
  if (input.source === 'public_link' || input.strictContactReference || input.replayDuplicate)
    return undefined;
  return input;
}

/** Where one occurrence lands, plus the series bookkeeping it carries. */
interface OccurrenceOpts {
  start: Date;
  /** A sold line can reserve several service units (explicit consumption is already total). */
  stockQuantity?: number;
  /** An in-place assistant move must not conflict with the row it is moving. */
  excludeBookingIds?: string[];
  /** Shared by every occurrence of one series; null for a standalone booking. */
  seriesId?: string | null;
  seriesIndex?: number | null;
  /** Today's 'YYYY-MM-DD' in the org's business timezone. Required (and only
   *  resolved) when `input.packageGrantId` is set — see `orgDateKey`. */
  today?: string | null;
  /** Minutes this occurrence must FIT, instead of the event type's own length:
   *  a container visit's shared WINDOW (`createBookingGroup`). Every member is
   *  written on it, and the lead's slot check is run against it, so the engine
   *  itself proves the whole visit fits the resource's day. The grid STEP stays
   *  the service's own, so a 3×15-min visit is still offered every 15 minutes. */
  windowLength?: number | null;
  /** Status the row (and its creation log entry) gets, instead of the event
   *  type's `requiresConfirmation` default: a service added to an EXISTING visit
   *  inherits the visit's status, so one event never shows two states at once
   *  (`addServiceToVisit`). */
  status?: string;
}

/** Native slot preflight, shared by previews and the write transaction. Only a write
 *  passes `lock`; previews stay read-only and never wait on a writer. */
async function prepareOccurrenceInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: CreateBookingInput,
  occ: OccurrenceOpts,
  lock = false,
) {
  const [et] = await tx
    .select()
    .from(schedEventTypes)
    .where(and(eq(schedEventTypes.id, input.eventTypeId), eq(schedEventTypes.orgId, ctx.tenantId)))
    .limit(1);
  if (!et || !et.active) throw new SlotUnavailableError();
  if (input.kindId) await assertOrgEventKind(tx, ctx.tenantId, input.kindId);

  const start = occ.start;
  // `windowLength` = a container visit's shared window; absent, an occupancy of
  // exactly the service's own length, which is every other caller.
  const fitLength = occ.windowLength ?? et.length;
  const end = new Date(start.getTime() + fitLength * MS_PER_MIN);

  // Candidate resources: the event type's active assignees (or the preferred one).
  let candidateIds = (
    await tx
      .select({ resourceId: schedEventTypeResources.resourceId })
      .from(schedEventTypeResources)
      .where(eq(schedEventTypeResources.eventTypeId, et.id))
  ).map((r) => r.resourceId);
  if (input.preferredResourceId)
    candidateIds = candidateIds.filter((r) => r === input.preferredResourceId);
  // Front-desk walk-in override: narrow to exactly this resource. A non-assignee
  // force id filters candidates to empty → SlotUnavailableError below (no silent reassign).
  if (input.forceResourceId) {
    candidateIds = candidateIds.filter((r) => r === input.forceResourceId);
    if (!candidateIds.length) throw new SlotUnavailableError('resource_not_assigned');
  }
  const active = await tx
    .select({ id: schedResources.id })
    .from(schedResources)
    .where(
      and(
        eq(schedResources.orgId, ctx.tenantId),
        inArray(
          schedResources.id,
          candidateIds.length ? candidateIds : ['00000000-0000-0000-0000-000000000000'],
        ),
        eq(schedResources.active, true),
      ),
    );
  candidateIds = active.map((r) => r.id);
  if (!candidateIds.length) throw new SlotUnavailableError();

  if (lock && !input.overrideConflicts) await lockResourcesForWrite(tx, ctx.tenantId, candidateIds);
  // A replay returns the existing receipt even if that time was since closed.
  const replay =
    lock && !input.overrideConflicts && input.replayDuplicate
      ? await findReplayInTx(tx, ctx, input, et.id)
      : null;
  if (replay) return { et, start, end, chosen: replay.resourceId, replay };
  await checkAgendaPlacement(tx, ctx.tenantId, [{ start, end }], createClosureConfirmation(input));

  let chosen: string;
  if (input.overrideConflicts) {
    // Walk-in override: event type + forced resource existence/active are already
    // validated above. Skip slot computation entirely and book at `start` verbatim
    // — the row still lands in sched_bookings, so it's picked up as a normal busy
    // interval by every future computeSlots call (no special-casing needed there).
    chosen = candidateIds[0];
  } else {
    const availability = await loadAvailability(tx, ctx.tenantId, candidateIds);
    if (availability.length) {
      const dayOff = await loadDayOffOverrides(
        tx,
        ctx.tenantId,
        candidateIds,
        ...localDateSpan(availability, start, end, et),
      );
      applyDayOffOverrides(availability, dayOff);
    }
    // TODO(handoff): this reads fewer visits than `getSlotsForEventType`, whose times count on from the
    // end of the previous visit, so a listed free time can be refused here. Hub issue #1681; minion-meta
    // proposals/2026-11-23-hub-agenda-closures-and-stock-count-followups.md.
    const pad = (Math.max(et.beforeBuffer, et.afterBuffer) + fitLength) * MS_PER_MIN;
    const busy = await loadBusyInTx(
      tx,
      ctx.tenantId,
      candidateIds,
      new Date(start.getTime() - pad),
      new Date(end.getTime() + pad),
      occ.excludeBookingIds,
    );

    const slots = computeSlots({
      eventType: {
        length: fitLength,
        // `slotInterval ?? length` is exactly what the engine falls back to, so
        // spelling it out changes nothing for a plain booking and keeps a
        // container's grid on the SERVICE's step instead of the window's.
        slotInterval: et.slotInterval ?? et.length,
        beforeBuffer: et.beforeBuffer,
        afterBuffer: et.afterBuffer,
        minimumBookingNotice: input.bypassRules ? 0 : et.minimumBookingNotice,
        periodType: input.bypassRules
          ? 'unlimited'
          : et.periodType === 'unlimited'
            ? 'unlimited'
            : 'rolling',
        periodDays: input.bypassRules ? null : et.periodDays,
        schedulingType:
          et.schedulingType === 'round_robin' || et.schedulingType === 'collective'
            ? et.schedulingType
            : null,
      },
      resources: availability,
      bookings: busy,
      rangeStart: start,
      rangeEnd: end,
      now: input.now ?? new Date(),
      serviceRules: serviceRulesOf(et),
      alignSlotStarts: input.alignSlotStarts,
    });
    const match = slots.find((s) => s.start.getTime() === start.getTime());
    if (!match || !match.resourceIds.length) throw new SlotUnavailableError();

    // Pick the resource: preferred if free, else least-loaded that day (round-robin), else first.
    chosen = match.resourceIds[0];
    if (input.preferredResourceId && match.resourceIds.includes(input.preferredResourceId)) {
      chosen = input.preferredResourceId;
    } else if (match.resourceIds.length > 1) {
      const loads = new Map<string, number>();
      for (const b of busy) loads.set(b.resourceId, (loads.get(b.resourceId) ?? 0) + 1);
      chosen = [...match.resourceIds].sort((a, b) => (loads.get(a) ?? 0) - (loads.get(b) ?? 0))[0];
    }
  }

  return { et, start, end, chosen, replay: null };
}

/** Same rule as crm-contacts `normPhone` (digits only); not imported to keep this module light. */
const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');

/** The live booking a `replayDuplicate` request repeats, or null. Keyed on the contact, else
 *  the phone; with neither there is no key. Same key with another name, email, phone or
 *  requested resource is refused (409); notes are not compared. */
async function findReplayInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: CreateBookingInput,
  eventTypeId: string,
): Promise<SchedBooking | null> {
  const phone = digits(input.attendeePhone);
  if (!input.crmContactId && !phone) return null;
  const live = await tx
    .select()
    .from(schedBookings)
    .where(
      and(
        eq(schedBookings.orgId, ctx.tenantId),
        eq(schedBookings.eventTypeId, eventTypeId),
        eq(schedBookings.startTime, input.start),
        notInArray(schedBookings.status, [...DEAD_BOOKING_STATUSES]),
      ),
    );
  const hit = live.find((b) =>
    input.crmContactId ? b.crmContactId === input.crmContactId : digits(b.attendeePhone) === phone,
  );
  if (!hit) return null;
  const same = (a: string | null | undefined, b: string | null | undefined) =>
    (a ?? '').trim() === (b ?? '').trim();
  if (
    !same(hit.attendeeName, input.attendeeName) ||
    !same(hit.attendeeEmail, input.attendeeEmail) ||
    digits(hit.attendeePhone) !== phone ||
    (input.preferredResourceId && input.preferredResourceId !== hit.resourceId)
  ) {
    const conflict = {
      id: hit.id,
      title: hit.title ?? null,
      start: hit.startTime.toISOString(),
      end: hit.endTime.toISOString(),
      resourceId: hit.resourceId,
    };
    throw new BookingConflictError(
      `booking ${hit.id} already exists for this contact, service and start with different details`,
      [conflict],
    );
  }
  return hit;
}

/**
 * Book ONE occurrence inside a caller's transaction. Everything a booking must
 * do atomically lives here: slot validation, the row, the package redemption
 * and the creation entry in the status log.
 *
 * Factored out of `createBooking` so a series can run N of these in a single
 * transaction — occurrences read their own predecessors back through
 * `loadBusyInTx` (same txn sees its own writes), so a series can't double-book
 * itself, and a failure on slot 3 rolls slots 1-2 and their redemptions back.
 */
async function bookOccurrenceInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: CreateBookingInput,
  occ: OccurrenceOpts,
): Promise<{ row: SchedBooking; created: boolean; replayed?: true }> {
  const { et, start, end, chosen, replay } = await prepareOccurrenceInTx(tx, ctx, input, occ, true);
  if (replay) return { row: replay, created: false, replayed: true };

  // Validate client-supplied crmContactId under the RLS-scoped tx. Shared UI
  // callers retain phone/email fallback for foreign/stale ids; strict assistant
  // references must instead identify a live contact in this org or fail closed.
  let crmContactId: string | null = null;
  if (input.crmContactId) {
    await assertSimulatedRegistrationContactAccess(tx, ctx, input.crmContactId);
    const [hit] = await tx
      .select({ id: crmContacts.id })
      .from(crmContacts)
      .where(
        and(
          eq(crmContacts.id, input.crmContactId),
          eq(crmContacts.orgId, ctx.tenantId),
          input.strictContactReference ? isNull(crmContacts.deletedAt) : undefined,
        ),
      )
      .limit(1);
    if (hit) crmContactId = hit.id;
    else if (input.strictContactReference) throw new SlotUnavailableError();
  }
  // The party-spine pick is stored on the booking too (not only resolved to a
  // contact and dropped): the POS handoff, the accounts view and the customer
  // card all key on `partyId`, and a booking that only remembered its contact
  // reached the till as a ticket-only name — no account, no document, no plan.
  // Validated in-org like the contact id above.
  let partyId: string | null = null;
  if (input.partyId) {
    await assertSimulatedRegistrationPartyAccess(tx, ctx, input.partyId);
    const [p] = await tx
      .select({ id: parties.id })
      .from(parties)
      .where(and(eq(parties.id, input.partyId), eq(parties.orgId, ctx.tenantId)))
      .limit(1);
    partyId = p?.id ?? null;
  }
  if (!crmContactId && partyId) {
    const [hit] = await tx
      .select({ id: crmContacts.id })
      .from(crmContacts)
      .where(and(eq(crmContacts.partyId, partyId), eq(crmContacts.orgId, ctx.tenantId)))
      .limit(1);
    if (hit) {
      await assertSimulatedRegistrationContactAccess(tx, ctx, hit.id);
      crmContactId = hit.id;
    }
  }
  if (!crmContactId)
    crmContactId =
      (
        await ensureCrmContact(tx, ctx.tenantId, {
          name: input.attendeeName,
          phone: input.attendeePhone,
          email: input.attendeeEmail,
          source: 'booking',
          firstTouch: input.firstTouch ?? null,
        })
      )?.id ?? null;

  // A supplied plan is a hint. Only stamp it when it exists for this client.
  const paymentPlanId =
    input.paymentPlanId &&
    (await clientOwnsPlanInTx(tx, ctx.tenantId, input.paymentPlanId, { partyId, crmContactId }))
      ? input.paymentPlanId
      : null;
  const uid = input.uid ?? globalThis.crypto.randomUUID();
  const status = occ.status ?? (et.requiresConfirmation ? 'pending' : 'accepted');

  const [row] = await tx
    .insert(schedBookings)
    .values({
      orgId: ctx.tenantId,
      uid,
      eventTypeId: et.id,
      resourceId: chosen,
      startTime: start,
      endTime: end,
      status,
      title: input.title ?? et.title,
      metadata: editableBookingMetadata(input.metadata),
      notes: input.notes ?? null,
      clientNote: input.clientNote ?? null,
      attendeeName: input.attendeeName ?? null,
      attendeeEmail: input.attendeeEmail ?? null,
      attendeePhone: input.attendeePhone ?? null,
      crmContactId,
      partyId,
      productId: et.productId,
      kindId: input.kindId ?? null,
      source: input.source ?? 'internal',
      packageGrantId: input.packageGrantId ?? null,
      paymentPlanId,
      seriesId: occ.seriesId ?? null,
      seriesIndex: occ.seriesIndex ?? null,
    })
    .onConflictDoNothing({ target: [schedBookings.orgId, schedBookings.uid] })
    .returning();
  if (!row) {
    // uid already used — return the existing booking (idempotent retry). No
    // redemption and no log row: this call created nothing.
    const [existing] = await tx
      .select()
      .from(schedBookings)
      .where(and(eq(schedBookings.orgId, ctx.tenantId), eq(schedBookings.uid, uid)))
      .limit(1);
    return { row: existing, created: false };
  }

  // Draw the session INSIDE this transaction: an exhausted/expired grant throws
  // and takes the booking row with it, so a session can never be handed out
  // without a booking (or a booking made without the session it claims).
  // TODO(handoff): spec 133 G2 — an agenda booking for a session already drawn
  // at the counter draws a SECOND one here, and the counter line stays
  // "pendiente". Proposal: minion-meta
  // proposals/2026-12-06-pos-existing-appointment-followups.md §G2.
  if (input.packageGrantId) {
    if (!occ.today) throw new Error('package redemption requires the org date key');
    await redeemSessionInTx(
      tx,
      ctx.tenantId,
      { grantId: input.packageGrantId, booking: row, actor: input.actor },
      occ.today,
    );
  }

  await tx.insert(schedBookingStatusLog).values({
    orgId: ctx.tenantId,
    bookingId: row.id,
    fromStatus: null, // null = the row recording creation
    toStatus: status,
    reason: null,
    changedBy: input.actor?.id ?? ctx.profileId ?? null,
  });
  await emitHubEvent(tx, { type: 'booking.created', orgId: ctx.tenantId, bookingId: row.id });
  if (row.productId) {
    let rows: Awaited<ReturnType<typeof planBookingAccrualSnapshotInTx>> = [];
    let resolutionFailed = false;
    try {
      // Read the accepted creation basis in the same owning transaction.
      rows = await planBookingAccrualSnapshotInTx(tx, ctx, {
        source: 'booking',
        sourceId: row.id,
        finProductId: row.productId,
        lines: input.consumption ?? null,
        quantity: occ.stockQuantity ?? 1,
      });
    } catch (error) {
      // A domain recipe refusal preserves booking acceptance for explicit
      // follow-up. Unexpected SQL failure cannot admit an unfrozen basis: like
      // failed intent admission, it rolls the owning transaction back.
      if (!(error instanceof StockError)) throw error;
      resolutionFailed = true;
    }
    await admitStockWorkInTx(
      tx,
      ctx,
      { source: 'booking', sourceId: row.id },
      {
        kind: 'booking_accrue',
        eventTypeId: row.eventTypeId,
        productId: row.productId,
        rows,
        ...(resolutionFailed ? { resolutionFailed: true } : {}),
      },
    );
  }
  return { row, created: true };
}

/**
 * Today's date key in the org's business timezone, resolved ONLY when a package
 * grant is in play (it costs a settings round-trip) and always BEFORE the
 * booking transaction opens — `getFinSettings` runs its own `withOrgCore`, and
 * withOrgCore must never nest.
 */
async function orgDateKey(
  ctx: CoreCtx,
  grantId: string | null | undefined,
): Promise<string | null> {
  if (!grantId) return null;
  return grantToday((await getFinSettings(ctx)).timezone);
}

/**
 * Post-commit accrual: expected stock consumption for the booked service.
 * Deliberately OUTSIDE the booking tx (a failed statement would poison it)
 * and fail-soft — a booking must never fail because of accrual bookkeeping.
 * Idempotent uid retries have created=false and never re-accrue.
 */
async function accrueForBooking(
  ctx: CoreCtx,
  row: SchedBooking,
  lines: AccrualLineInput[] | null,
  /** Units of service for the default recipe — a paid ticket line's qty
   *  (spec 120). Adjusted `lines` are taken as given. */
  quantity = 1,
): Promise<void> {
  if (!row.productId) return;
  try {
    if (await isModuleEnabled(ctx, 'stock')) {
      await accrueConsumption(ctx, {
        source: 'booking',
        sourceId: row.id,
        finProductId: row.productId,
        lines,
        quantity,
        expectedBookingEventTypeId: row.eventTypeId,
      });
    }
  } catch (e) {
    console.error('[scheduling] accrueConsumption failed (booking stands)', e);
  }
}

/** Agent-only preview: explicit contact references are authoritative, never silently replaced.
 * No contact creation, booking insert, log, event, or accrual runs here.
 */
export async function previewAssistantBooking(ctx: CoreCtx, input: CreateBookingInput) {
  return withOrgCore(ctx, async (tx) => {
    const { et, start, end, chosen } = await prepareOccurrenceInTx(tx, ctx, input, {
      start: input.start,
    });
    let contact: { id: string; name: string | null } | null = null;
    if (input.crmContactId) {
      const [hit] = await tx
        .select({ id: crmContacts.id, name: crmContacts.displayName })
        .from(crmContacts)
        .where(
          and(
            eq(crmContacts.id, input.crmContactId),
            eq(crmContacts.orgId, ctx.tenantId),
            isNull(crmContacts.deletedAt),
          ),
        )
        .limit(1);
      if (!hit) throw new SlotUnavailableError();
      contact = hit;
    }
    const [resource] = await tx
      .select({
        id: schedResources.id,
        name: schedResources.name,
        timezone: schedResources.timezone,
      })
      .from(schedResources)
      .where(and(eq(schedResources.id, chosen), eq(schedResources.orgId, ctx.tenantId)))
      .limit(1);
    if (!resource) throw new SlotUnavailableError();
    return {
      eventTypeId: et.id,
      serviceTitle: et.title,
      start: start.toISOString(),
      end: end.toISOString(),
      resourceId: resource.id,
      resourceName: resource.name,
      timezone: resource.timezone,
      crmContactId: contact?.id ?? null,
      contactName: contact?.name ?? null,
      contactResolution: contact ? 'existing' : 'resolve-or-create-on-confirm',
      attendeeName: input.attendeeName ?? null,
      attendeeEmail: input.attendeeEmail ?? null,
      attendeePhone: input.attendeePhone ?? null,
      notes: input.notes ?? null,
      availability: 'available-at-preview',
      reservesSlot: false,
    };
  });
}

export async function createBooking(
  ctx: CoreCtx,
  input: CreateBookingInput,
): Promise<SchedBooking & { replayed?: true; notesNotApplied?: true }> {
  if (input.overrideConflicts && !input.forceResourceId)
    throw new Error('overrideConflicts requires forceResourceId');
  const today = await orgDateKey(ctx, input.packageGrantId);
  const { row, created, replayed } = await withOrgCore(ctx, async (tx) => {
    if (input.uid) {
      // A retry must see the committed result before slot validation. Serialize
      // one request even if two attempts choose different times or resources.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`minion:sched-booking-uid:v1:${ctx.tenantId}:${input.uid}`}::text, 0))`,
      );
      const [existing] = await tx
        .select()
        .from(schedBookings)
        .where(and(eq(schedBookings.orgId, ctx.tenantId), eq(schedBookings.uid, input.uid)))
        .limit(1);
      if (existing) return { row: existing, created: false, replayed: true };
    }
    return bookOccurrenceInTx(tx, ctx, input, { start: input.start, today });
  });
  if (created) await accrueForBooking(ctx, row, input.consumption ?? null);
  if (!replayed) return withoutStockMarks(row);
  // The stored booking stands as it is; say so when the retry's notes were reworded.
  const notesNotApplied = (row.notes ?? '').trim() !== (input.notes ?? '').trim();
  return { ...withoutStockMarks(row), replayed, ...(notesNotApplied ? { notesNotApplied } : {}) };
}

/** A booking these statuses mean "this appointment is gone" — a line pointing at
 *  one is stuck, not idempotently re-playable. */
const DEAD_BOOKING_STATUSES = new Set(['cancelled', 'rejected', RETIRED_SERVICE_STATUS]);

export interface BookTicketLineInput extends CreateBookingInput {
  /** The submitted POS ticket the service was sold on. */
  ticketId: string;
  /** The `kind = 'service'` line to stamp. */
  lineId: string;
}

export interface BookTicketLineResult {
  booking: SchedBooking;
  /** false = the line was ALREADY linked to this live booking (idempotent replay). */
  created: boolean;
  /** true = the line was linked to an appointment that already existed (spec 133). */
  linked?: true;
}

/** The sale and line a book/link call works on, read org-scoped in its transaction. */
async function readSaleLineInTx(tx: CoreTx, ctx: CoreCtx, ticketId: string, lineId: string) {
  const [ticket] = await tx
    .select({
      id: posTickets.id,
      humanId: posTickets.humanId,
      status: posTickets.status,
      partyId: posTickets.partyId,
      crmContactId: posTickets.crmContactId,
      stockEntryId: posTickets.stockEntryId,
      stockWarning: posTickets.stockWarning,
    })
    .from(posTickets)
    .where(and(eq(posTickets.orgId, ctx.tenantId), eq(posTickets.id, ticketId)))
    .limit(1);
  // Org-scoped read: a foreign ticket id is "not found", never someone else's row.
  if (!ticket) throw new PosError('ticket not found', 'not_found');
  // BUG (2026-09-16 lifecycle-b QA): this compared against 'voided', but
  // voidTicket persists status 'void' (pos.service.ts) — the check could
  // never fire, so a voided ticket could still be scheduled after reload.
  if (ticket.status === 'void') throw new PosError('ticket is void', 'ticket_void');
  const [line] = await tx
    .select()
    .from(posTicketLines)
    .where(
      and(
        eq(posTicketLines.orgId, ctx.tenantId),
        eq(posTicketLines.id, lineId),
        eq(posTicketLines.ticketId, ticketId),
      ),
    )
    .limit(1);
  if (!line) throw new PosError('line not found', 'not_found');
  if (line.kind !== 'service') throw new PosError('line is not a service', 'line_not_service');
  return { ticket, line };
}

/**
 * Spec 133 R6: supplies of this line that left with its sale are not reserved or issued again.
 * All of them left: the appointment is marked and issues nothing. A part left (a short sale): the
 * appointment records that part and reserves only the rest, so its completion takes what is
 * available of the rest and flags what is not. False when nothing left with the sale.
 * The caller holds the stock gate, taken before the ticket row.
 */
async function settleSaleStockInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  ticket: {
    id: string;
    humanId: string | null;
    stockEntryId: string | null;
    stockWarning: unknown;
  },
  line: PosTicketLine,
  booking: Pick<SchedBooking, 'id' | 'status' | 'productId'>,
): Promise<'full' | 'part' | null> {
  const issue = await lineIssuedAtSaleInTx(tx, ctx, ticket, line);
  if (!issue) return null;
  const mark: SaleStockMark = {
    ticketId: ticket.id,
    humanId: ticket.humanId ?? '',
    lineId: line.id,
    at: new Date().toISOString(),
  };
  const completed = booking.status === 'completed';
  const own = completed ? await findEntryBySourceInTx(tx, ctx, 'booking', booking.id) : null;
  const twice = own?.status === 'submitted';
  await writeSaleMarkInTx(tx, ctx.tenantId, booking.id, {
    ...(issue.full
      ? { issuedAtSale: mark }
      : { issuedInPartAtSale: { ...mark, items: issue.items } }),
    ...(twice ? { issuedTwice: mark } : {}),
  });
  if (issue.full) return 'full';
  if (!completed) {
    const rest = await planBookingAccrualSnapshotInTx(tx, ctx, {
      source: 'booking',
      sourceId: booking.id,
      finProductId: booking.productId,
      lines: issue.missing.map(({ itemId, qtyConsumption }) => ({ itemId, qtyConsumption })),
    });
    await replaceOpenBookingReservationInTx(tx, ctx, guard, booking.id, rest, {
      archiveReleasedOverlap: true,
    });
  } else if (!twice) {
    // Already completed without a movement of its own: nothing will issue the rest any more.
    await flagBookingShortageInTx(
      tx,
      ctx.tenantId,
      booking.id,
      issue.missing.map(({ itemId, itemName, requested, qty }) => ({
        itemId,
        itemName,
        itemCode: '',
        requested,
        available: 0,
        deducted: plainQty(requested - qty),
      })),
    );
  }
  return 'part';
}

/**
 * Book an appointment for a sold POS service line — the ONE write the
 * `/pos/sell?step=schedule` flow makes.
 *
 * ## Transaction boundary
 *
 * INSIDE the single transaction, all-or-nothing:
 *   · the ticket/line authority + state checks (org-scoped; every id on the
 *     wire is a plain uuid column, so an unchecked one crosses tenants);
 *   · the booking row itself — slot/conflict validation, minimum notice and
 *     resource availability all still run in `bookOccurrenceInTx`;
 *   · the package redemption, when the booking draws a session from a grant;
 *   · the creation row in `sched_booking_status_log`;
 *   · the `pos_ticket_lines.booking_id` claim, which only fires while the
 *     column `is null`.
 * A failure anywhere — an unavailable slot, an exhausted grant, a line another
 * cashier claimed a millisecond earlier — rolls the booking back with it. That
 * is the whole point: the old two-call flow (`POST /api/scheduling/bookings`
 * then `POST /api/pos/tickets/:id/schedule`) left an ORPHAN appointment behind
 * whenever the second call failed, and the retry booked a SECOND one.
 *
 * AFTER the commit, deliberately fail-soft — the same line `createBooking`
 * draws, for the same reason: bookkeeping must never undo a committed
 * appointment.
 *   · the stock accrual for the booked service (`accrueForBooking`), which is
 *     idempotent and re-triggerable from the booking's accrual route;
 *   · reminders, which are a scheduled tick reading committed rows.
 *
 * Idempotency anchor is the LINE, not a client token: a double-submit finds it
 * already pointing at a live booking and gets that booking back with
 * `created: false` — never a second appointment.
 */
export async function bookAndLinkTicketLine(
  ctx: CoreCtx,
  input: BookTicketLineInput,
): Promise<BookTicketLineResult> {
  if (input.overrideConflicts && !input.forceResourceId)
    throw new Error('overrideConflicts requires forceResourceId');
  // Resolved BEFORE the transaction opens — `getFinSettings` runs its own
  // `withOrgCore`, and withOrgCore must never nest.
  const today = await orgDateKey(ctx, input.packageGrantId);

  // The paid line's qty — the reservation covers all of it (spec 120).
  let lineQty = 1;
  let marked = false;
  const out = await withOrgCore(ctx, async (tx): Promise<BookTicketLineResult> => {
    // The stock gate comes before the ticket row, as when a sale posts its stock.
    const guard = await lockStockWrite(tx, ctx);
    const { ticket, line } = await readSaleLineInTx(tx, ctx, input.ticketId, input.lineId);

    if (line.bookingId) {
      const [existing] = await tx
        .select()
        .from(schedBookings)
        .where(and(eq(schedBookings.orgId, ctx.tenantId), eq(schedBookings.id, line.bookingId)))
        .limit(1);
      // Replay of the same submit → the same appointment, 200, nothing created.
      if (existing && !DEAD_BOOKING_STATUSES.has(existing.status))
        return { booking: existing, created: false };
      // Linked to a cancelled/rejected (or vanished) booking: the line is stuck
      // and the `is null` claim below could never fire — say so explicitly.
      throw new PosError('line already scheduled', 'line_already_scheduled');
    }

    // The reminder channel needs a recipient. The till's DNI quick-add persists
    // the optional phone on the PARTY, so fall back to the party spine when the
    // form sent none.
    let attendeePhone = input.attendeePhone ?? null;
    if (!attendeePhone && ticket.partyId) {
      const [party] = await tx
        .select({ phone9: parties.phone9 })
        .from(parties)
        .where(and(eq(parties.orgId, ctx.tenantId), eq(parties.id, ticket.partyId)))
        .limit(1);
      attendeePhone = party?.phone9 ?? null;
    }

    // A walk-in ticket (no party at sale time) can pick/create a customer here
    // in the scheduling step. Stamp the ticket with that party so it is linked
    // the same as a sale that had a customer from the start — not just the
    // booking. Never overwrites an existing party.
    if (!ticket.partyId && input.partyId) {
      await tx
        .update(posTickets)
        .set({
          partyId: input.partyId,
          ...(input.attendeeName ? { customerName: input.attendeeName } : {}),
        })
        .where(and(eq(posTickets.orgId, ctx.tenantId), eq(posTickets.id, input.ticketId)));
    }

    const booked = await bookOccurrenceInTx(
      tx,
      ctx,
      { ...input, attendeePhone },
      { start: input.start, today, stockQuantity: Number(line.qty) || 1 },
    );

    const [claimed] = await tx
      .update(posTicketLines)
      .set({ bookingId: booked.row.id })
      .where(
        and(
          eq(posTicketLines.orgId, ctx.tenantId),
          eq(posTicketLines.id, input.lineId),
          eq(posTicketLines.ticketId, input.ticketId),
          isNull(posTicketLines.bookingId),
        ),
      )
      .returning({ id: posTicketLines.id });
    // Lost the race for the line → the booking just inserted goes back with it.
    if (!claimed) throw new PosError('line already scheduled', 'line_already_scheduled');

    // Spec 133: supplies that already left with the sale are not reserved or issued again.
    marked = Boolean(await settleSaleStockInTx(tx, ctx, guard, ticket, line, booked.row));

    lineQty = Number(line.qty) || 1;
    return { booking: booked.row, created: booked.created };
  });

  if (out.created && !marked)
    await accrueForBooking(ctx, out.booking, input.consumption ?? null, lineQty);
  return { ...out, booking: withoutStockMarks(out.booking) };
}

export interface LinkTicketLineInput {
  ticketId: string;
  lineId: string;
  /** The client's appointment that already exists (spec 133 "Usar la cita"). */
  bookingId: string;
}

/**
 * Link a sold service line to an appointment that already exists — the
 * schedule step's "Usar la cita del …" (meta spec 133 US3). Creates no
 * appointment and opens no reservation.
 *
 * Inside ONE transaction: the appointment row is locked, then checked (alive,
 * this client's, not charged by another live sale), and the line is claimed
 * while its `booking_id is null`. When the line's supplies already left with
 * the sale, the appointment is marked so its completion issues nothing; if it
 * was already completed with its own movement, `issuedTwice` records the
 * second deduction for a later stock correction (coordinator decision C2).
 * When the sale was short, only the rest stays reserved (`settleSaleStockInTx`).
 * After commit, fail-soft: the marked appointment's open reservation is released.
 *
 * Idempotent: replaying the same link returns the same appointment.
 */
export async function linkTicketLineToBooking(
  ctx: CoreCtx,
  input: LinkTicketLineInput,
): Promise<BookTicketLineResult> {
  let release = false;
  const out = await withOrgCore(ctx, async (tx): Promise<BookTicketLineResult> => {
    // The stock gate comes before the ticket row, as when a sale posts its stock.
    const guard = await lockStockWrite(tx, ctx);
    const { ticket, line } = await readSaleLineInTx(tx, ctx, input.ticketId, input.lineId);
    const [booking] = await tx
      .select()
      .from(schedBookings)
      .where(and(eq(schedBookings.orgId, ctx.tenantId), eq(schedBookings.id, input.bookingId)))
      .limit(1)
      .for('update');
    if (line.bookingId) {
      if (line.bookingId === input.bookingId && booking)
        return { booking, created: false, linked: true };
      throw new PosError('line already scheduled', 'line_already_scheduled');
    }
    if (!booking) throw new PosError('appointment not found', 'booking_not_found');
    if (RELEASING.has(booking.status) || booking.status === RETIRED_SERVICE_STATUS)
      throw new PosError('appointment is cancelled', 'booking_dead');
    const sale = { partyId: ticket.partyId, crmContactId: ticket.crmContactId };
    if (!(await sameClientInTx(tx, ctx.tenantId, booking, sale)))
      throw new PosError('appointment belongs to another client', 'booking_other_client');
    if (!line.finProductId || booking.productId !== line.finProductId)
      throw new PosError('matching appointment not found', 'booking_not_found');
    const other = line.planId
      ? null
      : await chargingSaleInTx(tx, ctx.tenantId, booking.id, line.id);
    if (other)
      throw new PosError(
        `appointment already charged on ${other.humanId}`,
        'booking_already_charged',
      );

    const [claimed] = await tx
      .update(posTicketLines)
      .set({ bookingId: booking.id })
      .where(
        and(
          eq(posTicketLines.orgId, ctx.tenantId),
          eq(posTicketLines.id, line.id),
          isNull(posTicketLines.bookingId),
        ),
      )
      .returning({ id: posTicketLines.id });
    if (!claimed) throw new PosError('line already scheduled', 'line_already_scheduled');

    const settled = await settleSaleStockInTx(tx, ctx, guard, ticket, line, booking);
    release = settled === 'full' && booking.status !== 'completed';
    return { booking, created: false, linked: true };
  });
  if (release) {
    try {
      if (await isModuleEnabled(ctx, 'stock'))
        await releaseAccruals(ctx, 'booking', out.booking.id);
    } catch (e) {
      // The completion guard releases them anyway; this only frees the forecast early.
      console.error('[scheduling] releaseAccruals after link failed (link stands)', e);
    }
  }
  return { ...out, booking: withoutStockMarks(out.booking) };
}

/** Hard cap on one series — a typo'd weekly course must not mint 10k rows. */
export const MAX_SERIES_SLOTS = 52;

export interface CreateBookingSeriesInput extends Omit<CreateBookingInput, 'start' | 'uid'> {
  /** One start instant per occurrence. Sorted ascending before booking, so
   *  `series_index` always follows chronological order (which is what the
   *  `scope: 'following'` cancel walks). */
  slots: Date[];
}

/**
 * Book N occurrences of one course in a SINGLE transaction (spec §3.3): they
 * share a generated `series_id`, carry `series_index` 0..N-1, and each draws a
 * session from the same grant. Any failure — an unavailable slot, an exhausted
 * package on the last one — rolls back every booking and every redemption, so
 * the client is never left with half a course and 3 sessions gone.
 */
export async function createBookingSeries(
  ctx: CoreCtx,
  input: CreateBookingSeriesInput,
): Promise<SchedBooking[]> {
  if (input.overrideConflicts && !input.forceResourceId)
    throw new Error('overrideConflicts requires forceResourceId');
  if (!input.slots.length) throw new Error('a series needs at least one slot');
  if (input.slots.length > MAX_SERIES_SLOTS)
    throw new Error(`a series is capped at ${MAX_SERIES_SLOTS} slots`);
  const slots = [...input.slots].sort((a, b) => a.getTime() - b.getTime());
  const today = await orgDateKey(ctx, input.packageGrantId);
  const seriesId = globalThis.crypto.randomUUID();

  const rows = await withOrgCore(ctx, async (tx) => {
    const [eventType] = await tx
      .select({ length: schedEventTypes.length })
      .from(schedEventTypes)
      .where(
        and(
          eq(schedEventTypes.orgId, ctx.tenantId),
          eq(schedEventTypes.id, input.eventTypeId),
          eq(schedEventTypes.active, true),
        ),
      )
      .limit(1);
    if (!eventType) throw new SlotUnavailableError();
    await checkAgendaPlacement(
      tx,
      ctx.tenantId,
      slots.map((start) => ({ start, end: new Date(+start + eventType.length * MS_PER_MIN) })),
      createClosureConfirmation(input),
    );
    const out: SchedBooking[] = [];
    for (let i = 0; i < slots.length; i++) {
      const { row, created } = await bookOccurrenceInTx(
        tx,
        ctx,
        { ...input, start: slots[i] },
        {
          start: slots[i],
          seriesId,
          seriesIndex: i,
          today,
        },
      );
      // Every occurrence generates its own uid, so "not created" means a uid
      // collision — treat it as a failed occurrence rather than silently
      // adopting someone else's booking into this series.
      if (!created) throw new SlotUnavailableError();
      out.push(row);
    }
    return out;
  });

  for (const row of rows) await accrueForBooking(ctx, row, input.consumption ?? null);
  return rows;
}

export interface ListBookingsOpts {
  from?: Date;
  to?: Date;
  status?: string[];
  resourceId?: string;
  crmContactId?: string;
  limit?: number;
  /** Field-level (Phase 4): redact attendee phone/email below the scheduling field level. */
  maskAttendeePii?: boolean;
}

function bookingListConditions(ctx: CoreCtx, opts: ListBookingsOpts) {
  const conds = [
    eq(schedBookings.orgId, ctx.tenantId),
    ne(schedBookings.status, RETIRED_SERVICE_STATUS),
  ];
  if (opts.from) conds.push(gte(schedBookings.startTime, opts.from));
  if (opts.to) conds.push(lte(schedBookings.startTime, opts.to));
  if (opts.status?.length) conds.push(inArray(schedBookings.status, opts.status));
  if (opts.resourceId) conds.push(eq(schedBookings.resourceId, opts.resourceId));
  if (opts.crmContactId) conds.push(eq(schedBookings.crmContactId, opts.crmContactId));
  return conds;
}

/** Assistant contract only; window count and rows share one SQL statement/snapshot. */
export async function queryAssistantBookings(
  ctx: CoreCtx,
  opts: ListBookingsOpts & { countOnly?: boolean } = {},
) {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 500), 1), 500);
  return withOrgCore(ctx, async (tx) => {
    const where = and(...bookingListConditions(ctx, opts));
    const statusCounts = sql<Record<string, number>>`(
      select coalesce(jsonb_object_agg(status_name, amount), '{}'::jsonb)
      from (
        select coalesce(${schedBookings.status}, 'unknown') status_name, count(*)::int amount
        from ${schedBookings} where ${where}
        group by ${schedBookings.status}
      ) booking_status_counts
    )`;
    const summary = {
      source: 'booking_ids',
      coverage: 'complete_filtered_population',
      people: 'not_computed',
      snapshot: 'same_statement',
    } as const;
    if (opts.countOnly) {
      const [row] = await tx
        .select({ total: sql<number>`count(*)`.mapWith(Number), statusCounts })
        .from(schedBookings)
        .where(where);
      return {
        bookings: [],
        total: row?.total ?? 0,
        returned: 0,
        truncated: false,
        limit,
        mode: 'count',
        statusCounts: row?.statusCounts ?? {},
        summary,
      };
    }
    const rows = await tx
      .select({
        ...getTableColumns(schedBookings),
        total: sql<number>`count(*) over()`.mapWith(Number),
        statusCounts,
      })
      .from(schedBookings)
      .where(where)
      .orderBy(desc(schedBookings.startTime), desc(schedBookings.id))
      .limit(limit);
    const total = rows[0]?.total ?? 0;
    const bookings = rows.map(({ total: _total, statusCounts: _counts, ...row }) => {
      const b = withoutStockMarks(row);
      return opts.maskAttendeePii
        ? {
            ...b,
            attendeeEmail: b.attendeeEmail ? maskPii(b.attendeeEmail) : b.attendeeEmail,
            attendeePhone: b.attendeePhone ? maskPii(b.attendeePhone) : b.attendeePhone,
          }
        : b;
    });
    return {
      bookings,
      total,
      returned: bookings.length,
      truncated: total > bookings.length,
      limit,
      mode: 'list',
      statusCounts: rows[0]?.statusCounts ?? {},
      summary,
    };
  });
}

export async function listBookings(
  ctx: CoreCtx,
  opts: ListBookingsOpts = {},
): Promise<SchedBooking[]> {
  const rows = await withOrgCore(ctx, (tx) => {
    const conds = bookingListConditions(ctx, opts);
    return tx
      .select()
      .from(schedBookings)
      .where(and(...conds))
      .orderBy(desc(schedBookings.startTime))
      .limit(Math.min(opts.limit ?? 500, 2000));
  }).then((found) => found.map(withoutStockMarks));
  if (!opts.maskAttendeePii) return rows;
  return rows.map((b) => ({
    ...b,
    attendeeEmail: b.attendeeEmail ? maskPii(b.attendeeEmail) : b.attendeeEmail,
    attendeePhone: b.attendeePhone ? maskPii(b.attendeePhone) : b.attendeePhone,
  }));
}

const SETTABLE = new Set(['accepted', 'pending', 'cancelled', 'rejected', 'completed', 'no_show']);
/** Por cerrar is still actionable. It is not a public status target. */
const isLiveStatus = isLiveBookingStatus;

/** A status change out of a final status: a closed appointment is corrected by
 *  a new booking, never reopened. Routes answer it as 409 `invalid_transition`. */
export class BookingTransitionError extends Error {
  readonly code = 'invalid_transition';
  constructor(
    public readonly from: string,
    public readonly to: string,
  ) {
    super(`booking is ${from}; it cannot become ${to}`);
    this.name = 'BookingTransitionError';
  }
}
/** Statuses meaning "this appointment did not happen": open accruals go back to
 *  stock AND the package session goes back to the client. `completed` is the
 *  only terminal status that KEEPS the session consumed (spec §3.2). */
const RELEASING = new Set(['cancelled', 'rejected', 'no_show']);

export interface StatusChangeOpts {
  /** Free text stored on the status-log row (and on the reversal). */
  reason?: string | null;
  actor?: Actor;
}

/** Hand every live session this booking drew back to the client. Idempotent —
 *  `reverseRedemptionInTx` returns an already-reversed row untouched. In-place
 *  reschedules retain the booking and its funding, so they never call this. */
async function reverseBookingRedemptionsInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  opts: StatusChangeOpts,
): Promise<void> {
  const live = await tx
    .select({ id: posPackageRedemptions.id })
    .from(posPackageRedemptions)
    .where(
      and(
        eq(posPackageRedemptions.orgId, orgId),
        eq(posPackageRedemptions.bookingId, bookingId),
        isNull(posPackageRedemptions.reversedAt),
      ),
    );
  for (const r of live)
    await reverseRedemptionInTx(tx, orgId, r.id, {
      reason: opts.reason ?? null,
      actor: opts.actor,
    });
}

/** The row write of a status change, INSIDE a caller's transaction: the row,
 *  its log entry and the package reversal. Extracted so `unscheduleVisit` can
 *  put the ticket-line release and every member's cancel in ONE transaction;
 *  `setBookingStatus` is this plus its own transaction and the post-commit
 *  accrual release. */
export async function setBookingStatusInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  status: string,
  opts: StatusChangeOpts,
): Promise<void> {
  if (status === TO_CLOSE) throw new Error(`invalid status: ${status}`);
  // `for update` so two clerks racing cancel/no-show on the same booking
  // serialise here — the second sees the first's status and writes neither a
  // duplicate log row nor a second reversal.
  const [current] = await tx
    .select({ status: schedBookings.status })
    .from(schedBookings)
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
    .limit(1)
    .for('update');
  if (!current || current.status === status) return;
  if (!isLiveStatus(current.status)) throw new BookingTransitionError(current.status, status);
  await tx
    .update(schedBookings)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)));
  await tx.insert(schedBookingStatusLog).values({
    orgId: ctx.tenantId,
    bookingId: id,
    fromStatus: current.status,
    toStatus: status,
    reason: opts.reason ?? null,
    changedBy: opts.actor?.id ?? ctx.profileId ?? null,
  });
  if (RELEASING.has(status)) await reverseBookingRedemptionsInTx(tx, ctx.tenantId, id, opts);
  // A cancelled/rejected booking hands its paid SERVICE back to the tray
  // (`listPendingSchedulingLines`). Product lines and no-shows keep the link.
  if (status === 'cancelled' || status === 'rejected')
    await tx
      .update(posTicketLines)
      .set({ bookingId: null })
      .where(
        and(
          eq(posTicketLines.orgId, ctx.tenantId),
          eq(posTicketLines.bookingId, id),
          eq(posTicketLines.kind, 'service'),
          inArray(
            posTicketLines.ticketId,
            sql`(select ${posTickets.id} from ${posTickets} where ${posTickets.orgId} = ${ctx.tenantId} and ${posTickets.status} not in ('void', 'voided'))`,
          ),
        ),
      );
  if (RELEASING.has(status))
    await admitStockWorkInTx(
      tx,
      ctx,
      { source: 'booking', sourceId: id },
      { kind: 'booking_release' },
    );
}

/**
 * Clock-only status gate. Candidate locks, the guarded status update and its
 * log insert share one statement. Concurrent ticks or staff edits cannot
 * double-log; rows busy with another edit are reconsidered next tick.
 * No release, payment, stock, or notification effects are admitted here.
 */
export async function markPastBookingsToClose(ctx: CoreCtx, cutoff: Date): Promise<number> {
  return withOrgCore(ctx, async (tx) => {
    const from = sql.join(
      CLOCK_SOURCE_STATUSES.map((status) => sql`${status}`),
      sql`, `,
    );
    const boundary = cutoff.toISOString();
    const changed = await tx.execute<{ booking_id: string }>(sql`
      with candidates as (
        select id, status
        from ${schedBookings}
        where org_id = ${ctx.tenantId} and status in (${from})
          and start_time < ${boundary}::timestamptz
        order by id
        for update skip locked
      ), transitioned as (
        update ${schedBookings} as b
        set status = ${TO_CLOSE}, updated_at = now()
        from candidates
        where b.org_id = ${ctx.tenantId} and b.id = candidates.id
          and b.status = candidates.status and b.start_time < ${boundary}::timestamptz
        returning b.org_id, b.id, candidates.status as from_status, b.status as to_status
      )
      insert into ${schedBookingStatusLog}
        (org_id, booking_id, from_status, to_status, reason, changed_by)
      select org_id, id, from_status, to_status, ${BOOKING_MIDNIGHT_REASON}, null
      from transitioned
      returning booking_id
    `);
    return changed.length;
  });
}

export async function setBookingStatus(
  ctx: CoreCtx,
  id: string,
  status: string,
  opts: StatusChangeOpts = {},
): Promise<void> {
  if (!SETTABLE.has(status)) throw new Error(`invalid status: ${status}`);
  await withOrgCore(ctx, (tx) => setBookingStatusInTx(tx, ctx, id, status, opts));
  if (RELEASING.has(status)) {
    // Post-commit + fail-soft; idempotent, so a lost release is re-triggerable.
    // Unconditional (not gated on "the status actually changed") to keep the
    // pre-existing retry path: a release that failed last time still lands.
    try {
      await releaseAccruals(ctx, 'booking', id);
    } catch (e) {
      console.error('[scheduling] releaseAccruals failed (status change stands)', e);
    }
  }
}

/** Update a booking's own event kind (spec §1/§2.1); null clears the override
 *  back to the event type's kind. Validated as an org kind when set. */
export async function setBookingKind(
  ctx: CoreCtx,
  id: string,
  kindId: string | null,
): Promise<void> {
  await withOrgCore(ctx, async (tx) => {
    if (kindId) await assertOrgEventKind(tx, ctx.tenantId, kindId);
    await tx
      .update(schedBookings)
      .set({ kindId, updatedAt: new Date() })
      .where(
        and(
          eq(schedBookings.id, id),
          eq(schedBookings.orgId, ctx.tenantId),
          ne(schedBookings.status, RETIRED_SERVICE_STATUS),
        ),
      );
  });
}

/** "this one" vs "the rest of the series" (spec §3.3). */
export type CancelScope = 'one' | 'following';

/**
 * Cancel a booking, optionally taking the rest of its series with it.
 *
 * `following` = this occurrence plus every LATER `series_index` that is still
 * live; already-completed past sessions are left alone (cancelling them would
 * hand back sessions the client actually took). Returns the ids it cancelled —
 * empty means the booking doesn't exist, which is the caller's 404.
 */
export async function cancelBooking(
  ctx: CoreCtx,
  id: string,
  opts: { scope?: CancelScope } & StatusChangeOpts = {},
): Promise<string[]> {
  const targets = await withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({
        id: schedBookings.id,
        seriesId: schedBookings.seriesId,
        seriesIndex: schedBookings.seriesIndex,
        status: schedBookings.status,
      })
      .from(schedBookings)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1);
    if (!row) return [];
    if (opts.scope !== 'following' || !row.seriesId || row.seriesIndex == null) return [row.id];
    const later = await tx
      .select({ id: schedBookings.id })
      .from(schedBookings)
      .where(
        and(
          eq(schedBookings.orgId, ctx.tenantId),
          eq(schedBookings.seriesId, row.seriesId),
          gt(schedBookings.seriesIndex, row.seriesIndex),
          inArray(schedBookings.status, [...ACTIVE_STATUSES]),
        ),
      )
      .orderBy(asc(schedBookings.seriesIndex));
    const laterIds = later.map((r) => r.id);
    // A final root is skipped so the rest of the series still cancels; alone,
    // it stays the target so the caller gets the refusal, not a 404.
    return isLiveStatus(row.status) || !laterIds.length ? [row.id, ...laterIds] : laterIds;
  });
  // One status change per booking: each is independently idempotent, reverses
  // its own redemption and writes its own log row.
  // TODO(handoff): a `following` cancel is N independent transactions, not one —
  // a failure on occurrence 3 leaves 1-2 cancelled (each with its session already
  // handed back, which is the safe direction) and the rest live. Retrying the
  // same call is idempotent and finishes the job, so this is a UX gap, not data
  // loss. See proposals/2026-09-13-pos-packages-plans-s1-followups.md.
  for (const target of targets) await setBookingStatus(ctx, target, 'cancelled', opts);
  return targets;
}

export interface UnscheduleVisitResult {
  /** False when the id matched no booking of this org — the caller's 404. */
  found: boolean;
  /** Members cancelled by this call (already-terminal ones are left alone). */
  cancelled: string[];
  /** Ticket lines handed back to the pending tray. */
  released: number;
}

/**
 * Un-schedule a whole EVENT (owner ask 2026-10-10: right-clicking an event
 * offers "unschedule … if the treatment(s) are paid for"): the paid services
 * go back to the till's "Servicios pagados sin agendar" tray and the
 * appointment is cancelled.
 *
 * ONE transaction, deliberately — unlike the visit-wide status walk
 * (`visitStatusResponse`, which reports partial application): releasing the
 * ticket lines WITHOUT cancelling would show the same treatment twice (in the
 * tray and on the calendar), and cancelling without releasing would strand paid
 * money on a line pointing at a dead booking. So both halves commit together or
 * neither does:
 *
 *   1. `pos_ticket_lines.booking_id = NULL` for every line of every member —
 *      which is precisely what `listPendingSchedulingLines` reads, so the
 *      service reappears in the tray (void tickets are excluded there anyway,
 *      and a line already unlinked is a no-op).
 *   2. every member that is not already terminal → `cancelled`, with its log
 *      row and its package-session reversal (`setBookingStatusInTx`).
 *
 * An ungrouped booking is its own single-member event, so the same call covers
 * it. `found: false` means the id matched nothing — the 404 is the caller's,
 * same contract as `cancelBooking`.
 *
 * Stock accruals are released AFTER the commit and fail-soft, exactly like
 * `setBookingStatus` does (idempotent, so a lost release is re-triggerable).
 */
export async function unscheduleVisit(
  ctx: CoreCtx,
  id: string,
  opts: StatusChangeOpts = {},
): Promise<UnscheduleVisitResult> {
  const reason = opts.reason ?? 'unscheduled';
  const result = await withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({
        metadata: schedBookings.metadata,
        resourceId: schedBookings.resourceId,
        status: schedBookings.status,
      })
      .from(schedBookings)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1);
    if (!row) return { found: false, cancelled: [], released: 0 };
    const groupId = groupIdOf(row.metadata);
    // Same member rule as `visitMembers`/`visitForBooking`: shared `groupId` on
    // the SAME resource, every status included.
    const members = groupId
      ? await tx
          .select({ id: schedBookings.id, status: schedBookings.status })
          .from(schedBookings)
          .where(
            and(
              eq(schedBookings.orgId, ctx.tenantId),
              sql`${schedBookings.metadata} ->> 'groupId' = ${groupId}`,
              eq(schedBookings.resourceId, row.resourceId),
            ),
          )
      : [{ id, status: row.status }];
    // A COMPLETED service was performed: its paid line must not return to the
    // tray and its status must not flip — unschedule only touches the members
    // still ahead of the customer (reviewer 2026-10-10).
    const pending = members.filter((m) => m.status !== 'completed');
    const ids = pending.map((m) => m.id);
    if (!ids.length) return { found: true, cancelled: [], released: 0 };
    const released = await tx
      .update(posTicketLines)
      .set({ bookingId: null })
      .where(and(eq(posTicketLines.orgId, ctx.tenantId), inArray(posTicketLines.bookingId, ids)))
      .returning({ id: posTicketLines.id });
    const cancelled: string[] = [];
    for (const mb of pending) {
      // Already cancelled/rejected/no-show: nothing to cancel, and
      // `setBookingStatusInTx` would no-op anyway.
      if (RELEASING.has(mb.status)) continue;
      await setBookingStatusInTx(tx, ctx, mb.id, 'cancelled', { ...opts, reason });
      cancelled.push(mb.id);
    }
    return { found: true, cancelled, released: released.length };
  });
  for (const cancelledId of result.cancelled) {
    try {
      await releaseAccruals(ctx, 'booking', cancelledId);
    } catch (e) {
      console.error('[scheduling] releaseAccruals failed (unschedule stands)', e);
    }
  }
  return result;
}

/** The two notes the detail drawer edits: `notes` internal, `clientNote` shown
 *  to the client. Only the keys present in `patch` are written. */
export async function updateBookingNotes(
  ctx: CoreCtx,
  id: string,
  patch: { notes?: string | null; clientNote?: string | null },
  expectedUpdatedAt?: Date,
): Promise<SchedBooking | null> {
  const set: { notes?: string | null; clientNote?: string | null; updatedAt: Date } = {
    updatedAt: new Date(),
  };
  if ('notes' in patch) set.notes = patch.notes ?? null;
  if ('clientNote' in patch) set.clientNote = patch.clientNote ?? null;
  const scope = and(
    eq(schedBookings.id, id),
    eq(schedBookings.orgId, ctx.tenantId),
    ne(schedBookings.status, RETIRED_SERVICE_STATUS),
  );
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .update(schedBookings)
      .set(set)
      .where(and(scope, staleGuard(schedBookings.updatedAt, expectedUpdatedAt)))
      .returning();
    if (row) return withoutStockMarks(row);
    if (expectedUpdatedAt) {
      const [current] = await tx.select().from(schedBookings).where(scope).limit(1);
      if (current) throw new StaleWriteError(withoutStockMarks(current));
    }
    return null;
  });
}

export async function getBooking(ctx: CoreCtx, id: string): Promise<SchedBooking | null> {
  const [row] = await withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(schedBookings)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1),
  );
  return row ?? null;
}

export interface RescheduleBookingInput extends ClosureConfirmation {
  start: Date;
  end: Date;
  /** Move to a different resource too (drag onto another staff column). Omit to
   *  keep the booking's current resource. */
  resourceId?: string;
  /**
   * Land the move even though it clashes (the calendar's "Move anyway" after the
   * conflict dialog). Mirrors `createBooking`'s own `overrideConflicts`, minus
   * its `forceResourceId` requirement: a move already names its target resource
   * explicitly, so there is no slot search to bypass.
   */
  overrideConflicts?: boolean;
}

/** Statuses a reschedule target must avoid clashing with (spec §3.2b) — wider
 *  than ACTIVE_STATUSES above (which only gates NEW-booking availability):
 *  a completed booking still occupies its resource's calendar slot. */
const CONFLICT_STATUSES = [...ACTIVE_STATUSES, 'completed'] as const;

/**
 * Every booking on `resourceId` that a `[start, end)` placement TRULY overlaps
 * (owner directive 2026-09-28: a staff-side move/merge/create clashes only on
 * a clear overlap, never on an event type's before/after buffer padding).
 * Buffers still govern the public slot generator (`slots.ts` `computeSlots`)
 * and the auto-placement path in `createBooking` above, which pad busy
 * intervals before choosing a slot — those are unchanged. `excludeIds` are the
 * rows being placed; `groupId` exempts the rest of one merged visit, whose
 * members are deliberately co-timed with each other.
 *
 * The one implementation — `rescheduleBookingInTx`, `groupBookingWith`,
 * `moveGroup` and `ungroupBooking` all call it, so a merged visit can never be
 * checked by a second, differently-behaving rule.
 */
async function findBookingConflicts(
  tx: CoreTx,
  ctx: CoreCtx,
  opts: {
    resourceId: string;
    start: Date;
    end: Date;
    excludeIds: string[];
    groupId?: string | null;
  },
): Promise<BookingConflict[]> {
  const others = await tx
    .select({
      id: schedBookings.id,
      start: schedBookings.startTime,
      end: schedBookings.endTime,
      title: schedBookings.title,
      metadata: schedBookings.metadata,
    })
    .from(schedBookings)
    .where(
      and(
        eq(schedBookings.orgId, ctx.tenantId),
        eq(schedBookings.resourceId, opts.resourceId),
        inArray(schedBookings.status, [...CONFLICT_STATUSES]),
        opts.excludeIds.length === 1
          ? ne(schedBookings.id, opts.excludeIds[0])
          : notInArray(schedBookings.id, opts.excludeIds),
      ),
    );
  const targetStart = opts.start.getTime();
  const targetEnd = opts.end.getTime();
  const conflicts: BookingConflict[] = [];
  for (const o of others) {
    if (opts.groupId && groupIdOf(o.metadata) === opts.groupId) continue;
    if (intervalsOverlap(targetStart, targetEnd, o.start.getTime(), o.end.getTime())) {
      conflicts.push({
        id: o.id,
        title: o.title ?? null,
        start: o.start.toISOString(),
        end: o.end.toISOString(),
        resourceId: opts.resourceId,
      });
    }
  }
  return conflicts;
}

/** The single-line message older clients/toasts read off a 409. */
function conflictMessage(conflicts: BookingConflict[]): string {
  const first = conflicts[0];
  return `Conflicts with "${first.title ?? 'a booking'}" from ${first.start} to ${first.end}`;
}

/**
 * Drag/drop or resize a booking (spec §3.2b). Org-scoped; rejects a
 * cancelled/rejected booking, a zero/negative-length move, or an inactive/
 * foreign target resource. Overlap policy is owned by `findBookingConflicts`;
 * the human caller may explicitly override conflicts and working hours.
 * Assistant moves instead enter through `rescheduleAssistantBooking` for strict
 * availability preflight before this shared in-place write.
 */
export async function rescheduleBooking(
  ctx: CoreCtx,
  id: string,
  input: RescheduleBookingInput,
): Promise<SchedBooking> {
  return withOrgCore(ctx, (tx) => rescheduleBookingInTx(tx, ctx, id, input));
}

async function rescheduleBookingInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  input: RescheduleBookingInput,
  minimumUpdatedAt?: Date,
): Promise<SchedBooking> {
  if (!(input.end.getTime() > input.start.getTime())) throw new Error('end must be after start');
  // Row lock before the resource lock: the one lock order every calendar writer keeps.
  const [existing] = await tx
    .select()
    .from(schedBookings)
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
    .limit(1)
    .for('update');
  if (!existing) throw new Error('booking not found');
  if (DEAD_BOOKING_STATUSES.has(existing.status))
    throw new Error(`cannot reschedule a ${existing.status} booking`);

  // TODO(handoff): before activating spec 134 for an org, route a moved
  // to_close booking through the Desagendar and reassignment flow. This slice
  // keeps the old move path and does not invent a transition out of to_close.
  // See meta proposals/2026-12-06-hub-booking-closure-activation.md.

  const resourceId = input.resourceId ?? existing.resourceId;
  if (input.resourceId) {
    const [res] = await tx
      .select({ id: schedResources.id })
      .from(schedResources)
      .where(
        and(
          eq(schedResources.id, input.resourceId),
          eq(schedResources.orgId, ctx.tenantId),
          eq(schedResources.active, true),
        ),
      )
      .limit(1);
    if (!res) throw new Error('invalid resourceId');
  }

  if (!input.overrideConflicts) await lockResourcesForWrite(tx, ctx.tenantId, [resourceId]);
  if (timeChanged(existing, input)) await checkAgendaPlacement(tx, ctx.tenantId, [input], input);
  const conflicts = await findBookingConflicts(tx, ctx, {
    resourceId,
    start: input.start,
    end: input.end,
    excludeIds: [id],
    // Members of the SAME merged visit never clash with each other: a merged
    // visit is deliberately co-timed (and was back-to-back before #370), so its
    // own buffers must not apply inside it. Legacy back-to-back groups still
    // depend on this while a member moves one row at a time.
    groupId: groupIdOf(existing.metadata),
  });
  if (conflicts.length && !input.overrideConflicts)
    throw new BookingConflictError(conflictMessage(conflicts), conflicts);

  // TODO(handoff): spec §3.2b allows a human reschedule outside working hours /
  // on a holiday / during staff leave. This shared write does not check those
  // rules (the assistant preflight does), nor return human warnings. Add a
  // `{ warnings: string[] }` return (checked against schedAvailability /
  // the org holiday+leave tables) when the calendar UI wants to show one.
  const [row] = await tx
    .update(schedBookings)
    .set({
      startTime: input.start,
      endTime: input.end,
      resourceId,
      updatedAt: minimumUpdatedAt
        ? new Date(Math.max(Date.now(), minimumUpdatedAt.getTime() + 1))
        : new Date(),
    })
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
    .returning();
  return row;
}

/** A rejected assistant move has no partial booking, status or funding effect. */
export class AssistantRescheduleError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'AssistantRescheduleError';
  }
}

export interface AssistantRescheduleInput {
  start: Date;
  resourceId?: string | null;
  expectedUpdatedAt?: Date;
  /** Legacy fields may identify the existing record, never replace its facts. */
  eventTypeId?: string;
  crmContactId?: string | null;
  attendeeName?: string | null;
  attendeeEmail?: string | null;
  attendeePhone?: string | null;
  notes?: string | null;
}

async function prepareAssistantRescheduleInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  input: AssistantRescheduleInput,
  commit: boolean,
) {
  if (!Number.isFinite(input.start.getTime()))
    throw new AssistantRescheduleError(400, 'start: invalid date');
  const query = tx
    .select()
    .from(schedBookings)
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
    .limit(1);
  // Serializes cancellation and concurrent moves of THIS booking. A preview
  // takes no row lock and ends without reserving the target slot.
  const [existing] = await (commit ? query.for('update') : query);
  if (!existing) throw new AssistantRescheduleError(404, 'booking not found');
  if (existing.status === 'cancelled' || existing.status === 'rejected')
    throw new AssistantRescheduleError(409, `cannot reschedule a ${existing.status} booking`);
  if (groupIdOf(existing.metadata))
    throw new AssistantRescheduleError(
      409,
      'This booking belongs to a group; use the group move flow.',
    );

  for (const field of [
    'eventTypeId',
    'crmContactId',
    'attendeeName',
    'attendeeEmail',
    'attendeePhone',
    'notes',
  ] as const) {
    if (input[field] !== undefined && (input[field] ?? null) !== (existing[field] ?? null))
      throw new AssistantRescheduleError(
        409,
        `${field}: reschedule cannot change this booking field; edit it separately.`,
      );
  }
  const duration = existing.endTime.getTime() - existing.startTime.getTime();
  if (!(duration > 0)) throw new AssistantRescheduleError(409, 'booking has an invalid duration');
  const resourceId = input.resourceId ?? existing.resourceId;
  const sameTarget =
    existing.startTime.getTime() === input.start.getTime() && existing.resourceId === resourceId;
  if (commit && !sameTarget && existing.updatedAt.getTime() !== input.expectedUpdatedAt?.getTime())
    throw new AssistantRescheduleError(409, 'booking changed; preview it again before confirming');

  let contact: { id: string; name: string | null } | null = null;
  if (existing.crmContactId) {
    const [hit] = await tx
      .select({ id: crmContacts.id, name: crmContacts.displayName })
      .from(crmContacts)
      .where(
        and(
          eq(crmContacts.id, existing.crmContactId),
          eq(crmContacts.orgId, ctx.tenantId),
          isNull(crmContacts.deletedAt),
        ),
      )
      .limit(1);
    if (!hit && !sameTarget)
      throw new AssistantRescheduleError(409, 'booking contact is unavailable');
    contact = hit ?? null;
  }
  const resourceQuery = tx
    .select({
      id: schedResources.id,
      name: schedResources.name,
      timezone: schedResources.timezone,
      active: schedResources.active,
    })
    .from(schedResources)
    .where(and(eq(schedResources.id, resourceId), eq(schedResources.orgId, ctx.tenantId)))
    .limit(1);
  // A move serializes with every other calendar writer before reading availability. A
  // same-target replay needs no lock and never writes again; a preview never locks.
  if (commit && !sameTarget) await lockResourcesForWrite(tx, ctx.tenantId, [resourceId]);
  const [resource] = await resourceQuery;
  if (!resource || (!sameTarget && !resource.active)) throw new SlotUnavailableError();

  const end = new Date(input.start.getTime() + duration);
  let serviceTitle: string | null;
  if (sameTarget) {
    // The stored target itself is a durable receipt. Replaying it must not
    // become a new write or fail because availability rules changed afterward.
    const [et] = await tx
      .select({ title: schedEventTypes.title })
      .from(schedEventTypes)
      .where(
        and(eq(schedEventTypes.id, existing.eventTypeId), eq(schedEventTypes.orgId, ctx.tenantId)),
      )
      .limit(1);
    if (!et) throw new SlotUnavailableError();
    serviceTitle = et.title;
  } else {
    const prepared = await prepareOccurrenceInTx(
      tx,
      ctx,
      {
        eventTypeId: existing.eventTypeId,
        start: input.start,
        preferredResourceId: resourceId,
        bypassRules: true,
      },
      { start: input.start, windowLength: duration / MS_PER_MIN, excludeBookingIds: [id] },
    );
    serviceTitle = prepared.et.title;
    const conflicts = await findBookingConflicts(tx, ctx, {
      resourceId,
      start: input.start,
      end,
      excludeIds: [id],
    });
    if (conflicts.length) throw new BookingConflictError(conflictMessage(conflicts), conflicts);
  }
  return { existing, start: input.start, end, resource, contact, serviceTitle, sameTarget };
}

/** Read-only strict assistant preview. Human drag/resize override policy stays unchanged. */
export async function previewAssistantReschedule(
  ctx: CoreCtx,
  id: string,
  input: AssistantRescheduleInput,
) {
  return withOrgCore(ctx, async (tx) => {
    const target = await prepareAssistantRescheduleInTx(tx, ctx, id, input, false);
    const row = target.existing;
    return {
      bookingId: row.id,
      eventTypeId: row.eventTypeId,
      serviceTitle: target.serviceTitle,
      oldStart: row.startTime.toISOString(),
      oldEnd: row.endTime.toISOString(),
      start: target.start.toISOString(),
      end: target.end.toISOString(),
      resourceId: target.resource.id,
      resourceName: target.resource.name,
      timezone: target.resource.timezone,
      crmContactId: row.crmContactId,
      contactName: target.contact?.name ?? null,
      attendeeName: row.attendeeName,
      attendeeEmail: row.attendeeEmail,
      attendeePhone: row.attendeePhone,
      expectedUpdatedAt: row.updatedAt.toISOString(),
      availability: target.sameTarget ? 'already-at-target' : 'available-at-preview',
      reservesSlot: false,
    };
  });
}

/**
 * The strict assistant move INSIDE a caller's transaction (spec 139 puts the move, the status
 * change and the follow-up result in one). `rescheduleAssistantBooking` is this in its own one.
 */
export async function rescheduleAssistantBookingInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  input: AssistantRescheduleInput & { expectedUpdatedAt: Date },
): Promise<{ booking: SchedBooking; outcome: 'moved' | 'already-at-target' }> {
  if (!input.expectedUpdatedAt || !Number.isFinite(input.expectedUpdatedAt.getTime()))
    throw new AssistantRescheduleError(400, 'expectedUpdatedAt is required from a booking preview');
  const target = await prepareAssistantRescheduleInTx(tx, ctx, id, input, true);
  if (target.sameTarget) return { booking: target.existing, outcome: 'already-at-target' };
  const booking = await rescheduleBookingInTx(
    tx,
    ctx,
    id,
    { start: target.start, end: target.end, resourceId: target.resource.id },
    target.existing.updatedAt,
  );
  return { booking, outcome: 'moved' };
}

/** Move and funding/link preservation commit together; retries never create replacements. */
export async function rescheduleAssistantBooking(
  ctx: CoreCtx,
  id: string,
  input: AssistantRescheduleInput & { expectedUpdatedAt: Date },
): Promise<{ booking: SchedBooking; outcome: 'moved' | 'already-at-target' }> {
  if (!input.expectedUpdatedAt || !Number.isFinite(input.expectedUpdatedAt.getTime()))
    throw new AssistantRescheduleError(400, 'expectedUpdatedAt is required from a booking preview');
  return withOrgCore(ctx, (tx) => rescheduleAssistantBookingInTx(tx, ctx, id, input));
}

/** `metadata.groupId` of a booking row, or null. The one reader of the shape. */
function groupIdOf(metadata: unknown): string | null {
  const id = (metadata as { groupId?: unknown } | null)?.groupId;
  return typeof id === 'string' && id ? id : null;
}

/** Who a booking is for — the identity both sides of a merge must share. The id
 *  column wins over the free-text name (two walk-in "Ana"s are not one visit).
 *  Mirrors `clientKeyOf` in `$lib/components/scheduling/booking-groups.ts`,
 *  which the calendar uses to decide whether to even OFFER the merge. */
function clientKeyOfRow(b: {
  partyId: string | null;
  crmContactId: string | null;
  attendeeName: string | null;
}): string | null {
  if (b.partyId) return `p:${b.partyId}`;
  if (b.crmContactId) return `c:${b.crmContactId}`;
  const name = b.attendeeName?.trim().toLowerCase();
  return name ? `n:${name}` : null;
}

/**
 * A merged visit ("container") is VIRTUAL — no row of its own. Its members are
 * the bookings sharing `metadata.groupId` on one resource, and since #370 they
 * all carry the SAME `start_time`/`end_time`: the container WINDOW. The window
 * is free to be any length; each member remembers what it was worth on its own:
 *
 *   `groupId`     — the visit
 *   `groupSeq`    — order inside it (0 = lead)
 *   `groupLength` — the member's ORIGINAL duration in minutes, restored when it
 *                   leaves the visit
 *
 * Owner ask 2026-09-25: "The container event can take on any duration without
 * worrying about the durations of its nested events. When the nested events are
 * separated, they take on their original durations pre-merge. A container event
 * can't hold a single event."
 *
 * Legacy #369 groups (back-to-back members, no seq/length stamps) still read and
 * render: every helper below falls back to a row's own current duration and to
 * (start, id) ordering, and the first `moveGroup`/merge normalises the group.
 */
interface GroupRow {
  id: string;
  startTime: Date;
  endTime: Date;
  metadata: unknown;
}

/** `metadata.groupSeq`, or null on a legacy/ungrouped row. */
function groupSeqOf(metadata: unknown): number | null {
  const n = (metadata as { groupSeq?: unknown } | null)?.groupSeq;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** Minutes. The stamped original duration, or — for a legacy row that never got
 *  one — the row's own current duration, which is what it was worth back when
 *  members were laid back-to-back. */
function groupLengthOf(row: GroupRow): number {
  const n = (row.metadata as { groupLength?: unknown } | null)?.groupLength;
  if (typeof n === 'number' && n > 0) return n;
  return durationMin(row);
}

function durationMin(row: GroupRow): number {
  return Math.max(1, Math.round((row.endTime.getTime() - row.startTime.getTime()) / MS_PER_MIN));
}

/** Visit order: the stamped `groupSeq`, then start time, then id. Unstamped rows
 *  sort after stamped ones, which is only reachable on half-migrated data. */
function sortGroupMembers<T extends GroupRow>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      (groupSeqOf(a.metadata) ?? Number.MAX_SAFE_INTEGER) -
        (groupSeqOf(b.metadata) ?? Number.MAX_SAFE_INTEGER) ||
      a.startTime.getTime() - b.startTime.getTime() ||
      a.id.localeCompare(b.id),
  );
}

/** The container window every member of a visit shares. */
export interface GroupWindow {
  start: Date;
  end: Date;
}

/** What one member must end up carrying: its place in the visit and what it is
 *  worth on its own. */
export interface GroupStamp {
  id: string;
  seq: number;
  length: number;
}

/**
 * Where a merge lands, as pure math (no db): `members` are the visit `moved`
 * joins (just the target when it is still ungrouped), `moved` is the dragged
 * booking. The window keeps the visit's start and GROWS by the moved booking's
 * own duration — the owner's "the container events take both their places".
 * Every member is (re)stamped, which is also what normalises a legacy group.
 */
export function planGroupMerge(
  members: GroupRow[],
  moved: GroupRow,
): { window: GroupWindow; stamps: GroupStamp[] } {
  const ordered = sortGroupMembers(members);
  const startMs = Math.min(...ordered.map((m) => m.startTime.getTime()));
  const endMs = Math.max(...ordered.map((m) => m.endTime.getTime()));
  const stamps = ordered.map((m, i) => ({
    id: m.id,
    seq: groupSeqOf(m.metadata) ?? i,
    length: groupLengthOf(m),
  }));
  const maxSeq = stamps.reduce((max, s) => Math.max(max, s.seq), -1);
  const movedLength = durationMin(moved);
  stamps.push({ id: moved.id, seq: maxSeq + 1, length: movedLength });
  return {
    window: { start: new Date(startMs), end: new Date(endMs + movedLength * MS_PER_MIN) },
    stamps,
  };
}

/** A visit of more procedures than this is a data-entry mistake, not a visit. */
export const MAX_GROUP_MEMBERS = 8;

export interface CreateBookingGroupInput extends Omit<CreateBookingInput, 'eventTypeId'> {
  /** The procedures of ONE visit, in pick order — which IS `metadata.groupSeq`.
   *  Duplicates are allowed (the same procedure twice). At least two: a single
   *  service is a plain booking, and "a container event can't hold a single
   *  event". */
  eventTypeIds: string[];
}

/**
 * Create a container visit from scratch (owner ask 2026-09-26: "create an event
 * with MULTIPLE procedures … a candidate for a container event") — the create-
 * time twin of `groupBookingWith`, which only ever merged bookings that already
 * existed.
 *
 * One transaction, one `groupId`, one window:
 *
 * - **Window** = `[start, start + Σ member lengths)`. Same arithmetic as
 *   `planGroupMerge`, which grows the window by the moved booking's OWN duration
 *   and never inserts buffers between members — the members are deliberately
 *   co-timed, so an inter-member buffer would be a gap inside one visit. The
 *   event type's before/after buffers still guard the window's OUTER edges, via
 *   the lead's slot computation and `findBookingConflicts` below.
 * - **Resource** — resolved ONCE, by booking the lead occurrence the ordinary
 *   way with the window as its occupancy: "any professional" therefore lands on
 *   a resource free for the WHOLE visit, not just the first procedure. Every
 *   later member is pinned to it (`forceResourceId`) and skips slot computation,
 *   which also re-validates that it is an assignee of that procedure.
 * - **Stamps** — `groupId` / `groupSeq` (pick order) / `groupLength` (each
 *   procedure's own minutes, what `planGroupSeparate` restores it to) go in as
 *   part of the insert, so no member is ever visible unstamped.
 *
 * Per-booking side effects stay per booking: each member gets its own status-log
 * creation row, `booking.created` event and stock accrual, exactly as a single
 * `createBooking` would.
 *
 * TODO(handoff): `packageGrantId`/`paymentPlanId` are drawn against the LEAD
 * member only — a grant is issued for ONE service, so redeeming it here would
 * be wrong whenever the grant's service is not the lead. The new-appointment
 * page therefore hides the package draw in multi-procedure mode. Pairing a
 * grant with its own member is tracked in meta
 * proposals/2026-09-25-hub-pos-calendar-color-followups.md.
 */
/**
 * Insert ONE pinned member of a visit, inside the caller's transaction: co-timed
 * with the visit on its resource, on the visit's shared window, stamped as part
 * of the insert so it is never visible unstamped.
 *
 * The lead (or, for `addServiceToVisit`, the visit that already exists) has
 * already proved the window fits that resource's day and is free; a co-timed
 * slot is something no slot engine would ever offer, so pinning
 * (`forceResourceId`) + skipping the computation (`overrideConflicts`) is the
 * only way to write it — and it still refuses a resource that is not an
 * assignee of THIS procedure (`SlotUnavailableError('resource_not_assigned')`).
 *
 * Shared by `createBookingGroup` (members 2..n) and `addServiceToVisit`.
 */
async function insertVisitMemberInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: CreateBookingInput,
  stamp: { groupId: string; seq: number; length: number },
  window: { start: Date; windowLength: number },
  resourceId: string,
  status?: string,
): Promise<SchedBooking> {
  const { row, created } = await bookOccurrenceInTx(
    tx,
    ctx,
    {
      ...input,
      metadata: {
        ...(input.metadata ?? {}),
        groupId: stamp.groupId,
        groupSeq: stamp.seq,
        groupLength: stamp.length,
      },
      forceResourceId: resourceId,
      overrideConflicts: true,
      uid: undefined,
      packageGrantId: null,
      paymentPlanId: null,
    },
    { start: window.start, windowLength: window.windowLength, today: null, status },
  );
  // Each member mints its own uid, so "not created" means a uid collision —
  // never adopt a stranger's booking into this visit.
  if (!created) throw new SlotUnavailableError();
  return row;
}

export async function createBookingGroup(
  ctx: CoreCtx,
  input: CreateBookingGroupInput,
): Promise<SchedBooking[]> {
  if (input.overrideConflicts && !input.forceResourceId)
    throw new Error('overrideConflicts requires forceResourceId');
  if (input.eventTypeIds.length < 2) throw new Error('a visit needs at least two procedures');
  if (input.eventTypeIds.length > MAX_GROUP_MEMBERS)
    throw new Error(`a visit is capped at ${MAX_GROUP_MEMBERS} procedures`);
  const today = await orgDateKey(ctx, input.packageGrantId);
  const groupId = globalThis.crypto.randomUUID();

  const rows = await withOrgCore(ctx, async (tx) => {
    const lengthRows = await tx
      .select({ id: schedEventTypes.id, length: schedEventTypes.length })
      .from(schedEventTypes)
      .where(
        and(
          eq(schedEventTypes.orgId, ctx.tenantId),
          inArray(schedEventTypes.id, input.eventTypeIds),
          eq(schedEventTypes.active, true),
        ),
      );
    const lengthOf = new Map(lengthRows.map((r) => [r.id, r.length]));
    const lengths = input.eventTypeIds.map((id) => {
      const len = lengthOf.get(id);
      // An unknown/inactive/foreign procedure is the same refusal a single
      // booking of it would give.
      if (!len) throw new SlotUnavailableError();
      return len;
    });
    const windowLength = lengths.reduce((a, b) => a + b, 0);

    const out: SchedBooking[] = [];
    for (let i = 0; i < input.eventTypeIds.length; i++) {
      const member = { ...input, eventTypeId: input.eventTypeIds[i] };
      const stamp = { groupId, seq: i, length: lengths[i] };
      if (i === 0) {
        const { row, created } = await bookOccurrenceInTx(
          tx,
          ctx,
          {
            ...member,
            metadata: { ...(input.metadata ?? {}), groupId, groupSeq: i, groupLength: lengths[i] },
          },
          { start: input.start, windowLength, today },
        );
        if (!created) throw new SlotUnavailableError();
        out.push(row);
        continue;
      }
      out.push(
        await insertVisitMemberInTx(
          tx,
          ctx,
          member,
          stamp,
          { start: input.start, windowLength },
          out[0].resourceId,
        ),
      );
    }

    // The lead's slot check only sees accepted/pending bookings; a `completed`
    // one still occupies the column (CONFLICT_STATUSES). One check, for the
    // whole window, exempting this visit's own members — the same call every
    // move and merge makes, so a container can't be validated by a second rule.
    if (!input.overrideConflicts) {
      const conflicts = await findBookingConflicts(tx, ctx, {
        resourceId: out[0].resourceId,
        start: out[0].startTime,
        end: out[0].endTime,
        excludeIds: out.map((r) => r.id),
        groupId,
      });
      if (conflicts.length) throw new BookingConflictError(conflictMessage(conflicts), conflicts);
    }
    return out;
  });

  for (const row of rows) await accrueForBooking(ctx, row, input.consumption ?? null);
  return rows;
}

/** One row's placement after a separation. `seq === null` = it LEAVES the visit
 *  (all three metadata keys are dropped); a number = it stays, re-seqed. */
export interface UngroupPlacement {
  id: string;
  start: Date;
  end: Date;
  seq: number | null;
}

/**
 * Where a separation lands, as pure math (no db). `detachId` is the member the
 * user pulled out.
 *
 * - 2 members or fewer: the container is DESTROYED — both become top-level and
 *   are laid out from the window start in seq order, each with its own restored
 *   `groupLength` ("a container event can't hold a single event").
 * - 3 or more: only `detachId` leaves, restored at the window END (the first
 *   free instant the container itself vouches for); the rest keep the window and
 *   are re-seqed 0..n-1.
 */
export function planGroupSeparate(
  members: GroupRow[],
  detachId: string,
): { destroyed: boolean; rows: UngroupPlacement[] } {
  const ordered = sortGroupMembers(members);
  const windowStart = Math.min(...ordered.map((m) => m.startTime.getTime()));
  const windowEnd = Math.max(...ordered.map((m) => m.endTime.getTime()));
  if (ordered.length <= 2) {
    let cursor = windowStart;
    const rows = ordered.map((m) => {
      const len = groupLengthOf(m) * MS_PER_MIN;
      const row = { id: m.id, start: new Date(cursor), end: new Date(cursor + len), seq: null };
      cursor += len;
      return row;
    });
    return { destroyed: true, rows };
  }
  const detached = ordered.find((m) => m.id === detachId);
  if (!detached) throw new Error('booking is not a member of this visit');
  const rest = ordered.filter((m) => m.id !== detachId);
  return {
    destroyed: false,
    rows: [
      {
        id: detached.id,
        start: new Date(windowEnd),
        end: new Date(windowEnd + groupLengthOf(detached) * MS_PER_MIN),
        seq: null,
      },
      ...rest.map((m, i) => ({
        id: m.id,
        start: new Date(windowStart),
        end: new Date(windowEnd),
        seq: i,
      })),
    ],
  };
}

/** Write one member: the window (and resource, when the visit changed column)
 *  plus its stamps — or, with `stamp: null`, its restored own time and no group
 *  keys at all. `updatedAt` parity with `rescheduleBookingInTx`, which likewise
 *  emits no event and touches no accrual (a time change is not a consumption
 *  change). */
async function writeGroupMember(
  tx: CoreTx,
  ctx: CoreCtx,
  placement: { id: string; start: Date; end: Date; resourceId?: string },
  stamp: { groupId: string; seq: number; length: number } | null,
): Promise<void> {
  await tx
    .update(schedBookings)
    .set({
      startTime: placement.start,
      endTime: placement.end,
      ...(placement.resourceId ? { resourceId: placement.resourceId } : {}),
      metadata: stamp
        ? sql`coalesce(${schedBookings.metadata}, '{}'::jsonb) || ${JSON.stringify({
            groupId: stamp.groupId,
            groupSeq: stamp.seq,
            groupLength: stamp.length,
          })}::jsonb`
        : GROUP_KEYS_STRIPPED,
      updatedAt: new Date(),
    })
    .where(and(eq(schedBookings.id, placement.id), eq(schedBookings.orgId, ctx.tenantId)));
}

const GROUP_KEYS_STRIPPED = sql`coalesce(${schedBookings.metadata}, '{}'::jsonb) - 'groupId' - 'groupSeq' - 'groupLength'`;

/** Every member of one visit, locked. Cancelled/rejected rows are not members:
 *  they do not render in the box and must not be dragged along. */
function selectGroupMembers(tx: CoreTx, ctx: CoreCtx, groupId: string, resourceId?: string) {
  return tx
    .select({
      id: schedBookings.id,
      startTime: schedBookings.startTime,
      endTime: schedBookings.endTime,
      metadata: schedBookings.metadata,
      eventTypeId: schedBookings.eventTypeId,
      resourceId: schedBookings.resourceId,
      // Always one of CONFLICT_STATUSES (the filter below) — `addServiceToVisit`
      // reads it off the lead so a new service inherits the visit's status.
      status: schedBookings.status,
    })
    .from(schedBookings)
    .where(
      and(
        eq(schedBookings.orgId, ctx.tenantId),
        sql`${schedBookings.metadata} ->> 'groupId' = ${groupId}`,
        inArray(schedBookings.status, [...CONFLICT_STATUSES]),
        ...(resourceId ? [eq(schedBookings.resourceId, resourceId)] : []),
      ),
    )
    .orderBy(asc(schedBookings.id))
    .for('update');
}

/**
 * Locks the visits these bookings belong to, every row in id order. Taken before anything else, so
 * no change to a visit holds one of its rows while it waits for another. Callers read the rows
 * again afterwards: this only fixes the order.
 */
async function lockVisitsOfInTx(tx: CoreTx, ctx: CoreCtx, ids: string[]): Promise<void> {
  const rows = await tx
    .select({ metadata: schedBookings.metadata })
    .from(schedBookings)
    .where(and(eq(schedBookings.orgId, ctx.tenantId), inArray(schedBookings.id, ids)));
  const groups = rows.flatMap((r) => groupIdOf(r.metadata) ?? []);
  await tx
    .select({ id: schedBookings.id })
    .from(schedBookings)
    .where(
      and(
        eq(schedBookings.orgId, ctx.tenantId),
        or(
          inArray(schedBookings.id, ids),
          groups.length
            ? inArray(sql<string>`${schedBookings.metadata} ->> 'groupId'`, groups)
            : undefined,
        ),
      ),
    )
    .orderBy(asc(schedBookings.id))
    .for('update');
}

/** Every service of one visit in reading order, locked: cancelled ones too, because the first
 *  of them all keeps the planned products. One a correction retired is no service of the visit
 *  any more, and the drawer leaves it out too (`visitForBooking`). */
async function lockVisitInTx(tx: CoreTx, ctx: CoreCtx, groupId: string, resourceId: string) {
  const rows = await tx
    .select({
      id: schedBookings.id,
      startTime: schedBookings.startTime,
      endTime: schedBookings.endTime,
      metadata: schedBookings.metadata,
      status: schedBookings.status,
    })
    .from(schedBookings)
    .where(
      and(
        eq(schedBookings.orgId, ctx.tenantId),
        sql`${schedBookings.metadata} ->> 'groupId' = ${groupId}`,
        eq(schedBookings.resourceId, resourceId),
      ),
    )
    .orderBy(asc(schedBookings.id))
    .for('update');
  return sortGroupMembers(rows.filter((r) => r.status !== RETIRED_SERVICE_STATUS));
}

const isLiveMember = (m: { status: string }) =>
  (CONFLICT_STATUSES as readonly string[]).includes(m.status);

/** `metadata.groupId` of one booking — how the `/group` route turns the dragged
 *  member's id into the visit `moveGroup` moves (400 when it is null). */
export async function bookingGroupId(ctx: CoreCtx, id: string): Promise<string | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({ metadata: schedBookings.metadata })
      .from(schedBookings)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1);
    return row ? groupIdOf(row.metadata) : null;
  });
}

/**
 * The visit `id` belongs to, as (id, status) pairs in `sortGroupMembers` order —
 * what a visit-wide status change iterates. Members are every row sharing
 * `metadata->>'groupId'` on the SAME resource of ANY status, exactly like the
 * drawer's `visitForBooking` facet (NOT `selectGroupMembers`, which hides the
 * terminal rows a status change must be able to report as skipped).
 *
 * `{ groupId: null, members: [] }` means "not a visit" — an ungrouped booking,
 * or an id this org does not have. Both leave the caller on its single-row path,
 * which is where the not-found answer already lives.
 */
export async function visitMembers(
  ctx: CoreCtx,
  id: string,
): Promise<{ groupId: string | null; members: { id: string; status: string }[] }> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({ metadata: schedBookings.metadata, resourceId: schedBookings.resourceId })
      .from(schedBookings)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1);
    const groupId = row ? groupIdOf(row.metadata) : null;
    if (!groupId) return { groupId: null, members: [] };
    const rows = await tx
      .select({
        id: schedBookings.id,
        startTime: schedBookings.startTime,
        endTime: schedBookings.endTime,
        metadata: schedBookings.metadata,
        status: schedBookings.status,
      })
      .from(schedBookings)
      .where(
        and(
          eq(schedBookings.orgId, ctx.tenantId),
          sql`${schedBookings.metadata} ->> 'groupId' = ${groupId}`,
          eq(schedBookings.resourceId, row!.resourceId),
        ),
      );
    return {
      groupId,
      members: sortGroupMembers(rows).map((m) => ({ id: m.id, status: m.status })),
    };
  });
}

/**
 * Merge `id` into the visit `withId` belongs to (owner ask 2026-09-25: dragging
 * an event onto another one for the same client and team member joins them into
 * a single block).
 *
 * All members end up on the SHARED WINDOW `[visit start, visit end + moved
 * duration]` with `groupId`/`groupSeq`/`groupLength` stamped, in ONE transaction
 * with the rows locked `for update`. The window is conflict-checked ONCE against
 * non-members on the resource; a clash throws `BookingConflictError` unless
 * `overrideConflicts` (the calendar's merge confirmation is the only question it
 * asks, so it always overrides). Rejects a cross-resource or cross-client
 * merge: the drag UI only offers it for matching pairs, but this is the trust
 * boundary.
 */
export async function groupBookingWith(
  ctx: CoreCtx,
  id: string,
  withId: string,
  opts: ClosureConfirmation & { overrideConflicts?: boolean } = {},
): Promise<{ groupId: string }> {
  if (id === withId) throw new Error('cannot merge a booking with itself');
  return withOrgCore(ctx, async (tx) => {
    await lockVisitsOfInTx(tx, ctx, [id, withId]);
    const rows = await tx
      .select()
      .from(schedBookings)
      .where(and(eq(schedBookings.orgId, ctx.tenantId), inArray(schedBookings.id, [id, withId])))
      .for('update');
    const moved = rows.find((r) => r.id === id);
    const target = rows.find((r) => r.id === withId);
    if (!moved || !target) throw new Error('booking not found');
    if (moved.resourceId !== target.resourceId) throw new Error('a merged visit is one resource');
    const key = clientKeyOfRow(moved);
    if (!key || key !== clientKeyOfRow(target)) throw new Error('a merged visit is one client');

    const targetGroupId = groupIdOf(target.metadata);
    const groupId = targetGroupId ?? crypto.randomUUID();
    // The visit as it stands: the target alone, or every row already sharing its
    // groupId on that resource (the moved row is never one of them).
    const siblings = targetGroupId
      ? (await selectGroupMembers(tx, ctx, groupId, target.resourceId)).filter((m) => m.id !== id)
      : [];
    const members: GroupRow[] = siblings.length ? siblings : [target];

    const { window, stamps } = planGroupMerge(members, moved);
    if (!opts.overrideConflicts) await lockResourcesForWrite(tx, ctx.tenantId, [target.resourceId]);
    if ([...members, moved].some((member) => timeChanged(member, window)))
      await checkAgendaPlacement(tx, ctx.tenantId, [window], opts);
    const conflicts = await findBookingConflicts(tx, ctx, {
      resourceId: target.resourceId,
      start: window.start,
      end: window.end,
      excludeIds: stamps.map((s) => s.id),
      groupId,
    });
    if (conflicts.length && !opts.overrideConflicts)
      throw new BookingConflictError(conflictMessage(conflicts), conflicts);

    for (const s of stamps)
      await writeGroupMember(
        tx,
        ctx,
        { id: s.id, start: window.start, end: window.end },
        { groupId, seq: s.seq, length: s.length },
      );
    return { groupId };
  });
}

/**
 * One custom-column write that rides on a booking move (HC-011): the calendar's
 * drop into another subcolumn of a custom SELECT column. Applied inside the
 * move's own transaction, after its conflict check and before commit, so lane
 * and time land together or not at all. `recordId` must be one of the bookings
 * the command is moving — the move route is not a general value writer.
 */
export interface BookingPropertyWrite {
  propertyId: string;
  recordId: string;
  value: unknown;
  expectedVersion: number;
}
/** The custom-property table every booking surface classifies on. */
const BOOKINGS_TABLE = 'scheduling.bookings';
async function writeBookingProperties(
  tx: CoreTx,
  ctx: CoreCtx,
  writes: BookingPropertyWrite[] | undefined,
  memberIds: readonly string[],
): Promise<void> {
  for (const w of writes ?? []) {
    if (!memberIds.includes(w.recordId))
      throw new Error('property record is not part of this booking');
    await putCustomPropertyValueInTx(
      tx,
      ctx,
      BOOKINGS_TABLE,
      w.propertyId,
      w.recordId,
      w.value,
      w.expectedVersion,
    );
  }
}

export interface MoveGroupInput extends ClosureConfirmation {
  start: Date;
  end: Date;
  /** Move the whole visit to another staff column too. */
  resourceId?: string;
  /** "Move anyway" after the calendar's conflict dialog. */
  overrideConflicts?: boolean;
  /** Custom-column writes committed with the move (one per member). */
  properties?: BookingPropertyWrite[];
}

/** A container can be dragged/resized to any length, but not to nothing — the
 *  calendar's own snap grid is 5 minutes. */
const MIN_GROUP_WINDOW_MIN = 5;

/**
 * Drag or resize a whole merged visit: every member of `groupId` gets the same
 * window (and resource) in ONE transaction, with ONE conflict check for the
 * window against non-members. This is what makes a container behave like a
 * single event — the old N-sequential-reschedules path made the box expand and
 * contract between PATCHes, and shrinking it below the last member's start threw
 * "end must be after start".
 *
 * Side-effect parity with `rescheduleBookingInTx`: `updatedAt` only. That path
 * emits no hub event and touches no accrual either (accruals follow consumption
 * and status, not time), so there is nothing else to mirror.
 */
export async function moveGroup(
  ctx: CoreCtx,
  groupId: string,
  input: MoveGroupInput,
): Promise<{ moved: number }> {
  if (!(input.end.getTime() > input.start.getTime())) throw new Error('end must be after start');
  if (input.end.getTime() - input.start.getTime() < MIN_GROUP_WINDOW_MIN * MS_PER_MIN)
    throw new Error(`a visit is at least ${MIN_GROUP_WINDOW_MIN} minutes long`);
  return withOrgCore(ctx, async (tx) => {
    const members = await selectGroupMembers(tx, ctx, groupId);
    if (!members.length) throw new Error('visit not found');
    if (input.resourceId) {
      const [res] = await tx
        .select({ id: schedResources.id })
        .from(schedResources)
        .where(
          and(
            eq(schedResources.id, input.resourceId),
            eq(schedResources.orgId, ctx.tenantId),
            eq(schedResources.active, true),
          ),
        )
        .limit(1);
      if (!res) throw new Error('invalid resourceId');
    }
    const ordered = sortGroupMembers(members);
    const resourceId = input.resourceId ?? ordered[0].resourceId;
    if (!input.overrideConflicts) await lockResourcesForWrite(tx, ctx.tenantId, [resourceId]);
    if (ordered.some((member) => timeChanged(member, input)))
      await checkAgendaPlacement(tx, ctx.tenantId, [input], input);
    const conflicts = await findBookingConflicts(tx, ctx, {
      resourceId,
      start: input.start,
      end: input.end,
      excludeIds: ordered.map((m) => m.id),
      groupId,
    });
    if (conflicts.length && !input.overrideConflicts)
      throw new BookingConflictError(conflictMessage(conflicts), conflicts);

    for (const [i, m] of ordered.entries())
      await writeGroupMember(
        tx,
        ctx,
        { id: m.id, start: input.start, end: input.end, resourceId },
        // `groupLengthOf` is read BEFORE the write, so a legacy row's pre-move
        // duration is what gets stamped — otherwise the shared window would
        // become its "original" length and a later separation would restore the
        // whole visit's duration to every member.
        { groupId, seq: groupSeqOf(m.metadata) ?? i, length: groupLengthOf(m) },
      );
    await writeBookingProperties(
      tx,
      ctx,
      input.properties,
      ordered.map((m) => m.id),
    );
    return { moved: ordered.length };
  });
}

/**
 * Take one booking out of its merged visit (the calendar's "Separate"), restoring
 * pre-merge durations per `planGroupSeparate`: 2 members destroy the container,
 * 3+ detach just this one at the window end. Idempotent on an ungrouped booking.
 *
 * The restored placement is conflict-checked against non-members (it reaches
 * past the container window), so the calendar can show its dialog; "Move anyway"
 * retries with `overrideConflicts`.
 */
export async function ungroupBooking(
  ctx: CoreCtx,
  id: string,
  opts: ClosureConfirmation & { overrideConflicts?: boolean } = {},
): Promise<{ destroyed: boolean }> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({
        id: schedBookings.id,
        metadata: schedBookings.metadata,
        resourceId: schedBookings.resourceId,
      })
      .from(schedBookings)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1);
    if (!row) throw new Error('booking not found');
    const groupId = groupIdOf(row.metadata);
    if (!groupId) {
      // Nothing to leave; still strip stale stamps so the row is clean.
      await tx
        .update(schedBookings)
        .set({ metadata: GROUP_KEYS_STRIPPED, updatedAt: new Date() })
        .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)));
      return { destroyed: false };
    }
    const visit = await lockVisitInTx(tx, ctx, groupId, row.resourceId);
    const members = visit.filter(isLiveMember);
    const byId = new Map(members.map((m) => [m.id, m]));
    if (!byId.has(id)) throw new Error('booking is not a member of this visit');

    const plan = planGroupSeparate(members, id);
    await checkAgendaPlacement(
      tx,
      ctx.tenantId,
      plan.rows.filter((placement) => timeChanged(byId.get(placement.id)!, placement)),
      opts,
    );
    const memberIds = members.map((m) => m.id);
    const conflicts: BookingConflict[] = [];
    if (!opts.overrideConflicts) await lockResourcesForWrite(tx, ctx.tenantId, [row.resourceId]);
    // Only the rows that LEAVE can clash: whoever keeps the window keeps a
    // placement the container already occupied.
    for (const r of plan.rows) {
      if (r.seq !== null) continue;
      conflicts.push(
        ...(await findBookingConflicts(tx, ctx, {
          resourceId: row.resourceId,
          start: r.start,
          end: r.end,
          excludeIds: memberIds,
          groupId,
        })),
      );
    }
    if (conflicts.length && !opts.overrideConflicts) {
      const seen = new Set<string>();
      const unique = conflicts.filter((c) => {
        if (seen.has(c.id)) return false;
        seen.add(c.id);
        return true;
      });
      throw new BookingConflictError(conflictMessage(unique), unique);
    }

    for (const r of plan.rows)
      await writeGroupMember(
        tx,
        ctx,
        { id: r.id, start: r.start, end: r.end },
        r.seq === null ? null : { groupId, seq: r.seq, length: groupLengthOf(byId.get(r.id)!) },
      );

    // The first service (spec Slice 4 item 1) carries the event's product lines. A paid one goes
    // with the booking its sale names, so it stays paid on whichever side that booking lands.
    // The rest stay with the visit; when it ends, with its first live service.
    const [first] = plan.destroyed
      ? members
      : await lockVisitInTx(tx, ctx, groupId, row.resourceId);
    const home = first?.id ?? plan.rows.find((r) => r.seq === 0)!.id;
    await moveVisitProductsInTx(
      tx,
      ctx.tenantId,
      visit[0].id,
      visit.map((m) => m.id),
      (payer) => (payer && (plan.destroyed || payer === id) ? payer : home),
    );
    return { destroyed: plan.destroyed };
  });
}

/**
 * Fan-deck drag-to-reorder (owner ask 2026-09-29: "dragging the fanned out
 * container events to reorder them" — the drag alternative to a Separate
 * button). Restamps `groupSeq` 0..n-1 to match `ids`' order, in one
 * transaction; the event's product lines follow a new lead. The shared window
 * and every member's own `groupLength` are untouched, so this can never itself
 * throw a time conflict.
 *
 * `ids` must be exactly the visit's member ids, of ANY status: unlike
 * `selectGroupMembers` (which only locks CONFLICT_STATUSES rows for a
 * move/merge/detach — a cancelled member must never be dragged along by
 * those), a reorder has to restamp a cancelled member too, since the fan deck
 * keeps rendering it in its dragged position. A mismatched set — stale from
 * before another user cancelled or detached a member — is rejected outright
 * rather than silently dropping or duplicating a seq.
 */
export async function reorderVisit(
  ctx: CoreCtx,
  groupId: string,
  ids: string[],
): Promise<{ reordered: number }> {
  return withOrgCore(ctx, async (tx) => {
    const members = await tx
      .select({
        id: schedBookings.id,
        startTime: schedBookings.startTime,
        endTime: schedBookings.endTime,
        metadata: schedBookings.metadata,
        resourceId: schedBookings.resourceId,
      })
      .from(schedBookings)
      .where(
        and(
          eq(schedBookings.orgId, ctx.tenantId),
          sql`${schedBookings.metadata} ->> 'groupId' = ${groupId}`,
          // Replaced by a correction: no screen shows it, so `ids` cannot name it.
          ne(schedBookings.status, RETIRED_SERVICE_STATUS),
        ),
      )
      .orderBy(asc(schedBookings.id))
      .for('update');
    if (!members.length) throw new Error('visit not found');
    const memberIds = new Set(members.map((m) => m.id));
    if (
      ids.length !== members.length ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !memberIds.has(id))
    )
      throw new Error("ids must match the visit's member set exactly");

    for (const [seq, id] of ids.entries())
      await tx
        .update(schedBookings)
        .set({
          metadata: sql`coalesce(${schedBookings.metadata}, '{}'::jsonb) || ${JSON.stringify({ groupSeq: seq })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)));
    // One lead per resource, the way every reader resolves it (`visitMembers`).
    for (const resourceId of new Set(members.map((m) => m.resourceId))) {
      const own = members.filter((m) => m.resourceId === resourceId);
      const newLead = ids.find((id) => own.some((m) => m.id === id))!;
      await moveVisitProductsInTx(
        tx,
        ctx.tenantId,
        sortGroupMembers(own)[0].id,
        own.map((m) => m.id),
        () => newLead,
      );
    }
    return { reordered: ids.length };
  });
}

/**
 * Add a service to the EVENT `bookingId` belongs to (owner ask 2026-10-07:
 * "events are separate from treatments; an event can contain one or more
 * services" — the detail drawer's "+ service", not a drag-merge of two existing
 * bookings).
 *
 * `bookingId` may be an ungrouped single booking — it becomes seq 0 of a fresh
 * groupId, keeping its current duration as its own `groupLength` — or any member
 * of a visit that already exists. Either way, in ONE transaction with the
 * members locked `for update`:
 *
 * - **Window** grows by the new service's length at the END, through
 *   `planGroupMerge` (the new row is its `moved`), so a grow-by-add and a
 *   grow-by-drag can never disagree.
 * - **Resource** is the visit's own; the insert re-validates it is an assignee
 *   of the new procedure (`resource_not_assigned`), exactly as a member of
 *   `createBookingGroup` does.
 * - **Status** is inherited from the lead when the lead still occupies the
 *   column (CONFLICT_STATUSES), so one event never shows two states; a
 *   cancelled/rejected anchor gets a fresh `accepted` service instead.
 * - **Conflicts**: ONE `findBookingConflicts` for the grown window, exempting
 *   the visit's own members → `BookingConflictError` unless `overrideConflicts`.
 *
 * Per-booking side effects stay per booking: the new member gets its own
 * status-log creation row, `booking.created` event (both inside
 * `bookOccurrenceInTx`) and post-commit stock accrual — the existing members are
 * only re-windowed, which is a time change and therefore emits nothing, same as
 * `moveGroup`.
 *
 * TODO(handoff): `notes`/`clientNote`/`packageGrantId`/`paymentPlanId` are NOT
 * copied onto the added service — internal notes are per-row free text and a
 * grant is issued for ONE service (same reason `createBookingGroup` draws them
 * against the lead only). Pairing a grant with its own member is tracked in meta
 * proposals/2026-09-25-hub-pos-calendar-color-followups.md.
 */
export async function addServiceToVisit(
  ctx: CoreCtx,
  bookingId: string,
  eventTypeId: string,
  opts: ClosureConfirmation & { overrideConflicts?: boolean } = {},
): Promise<{ groupId: string; booking: { id: string }; members: number }> {
  const row = await withOrgCore(ctx, async (tx) => {
    await lockVisitsOfInTx(tx, ctx, [bookingId]);
    const [anchor] = await tx
      .select()
      .from(schedBookings)
      .where(and(eq(schedBookings.id, bookingId), eq(schedBookings.orgId, ctx.tenantId)))
      .for('update');
    if (!anchor) throw new Error('booking not found');

    // An unknown/inactive/foreign procedure is the same refusal a single booking
    // of it would give.
    const [et] = await tx
      .select()
      .from(schedEventTypes)
      .where(
        and(
          eq(schedEventTypes.id, eventTypeId),
          eq(schedEventTypes.orgId, ctx.tenantId),
          eq(schedEventTypes.active, true),
        ),
      )
      .limit(1);
    if (!et) throw new SlotUnavailableError();

    const existingGroupId = groupIdOf(anchor.metadata);
    const groupId = existingGroupId ?? globalThis.crypto.randomUUID();
    const siblings = existingGroupId
      ? await selectGroupMembers(tx, ctx, groupId, anchor.resourceId)
      : [];
    // An ungrouped anchor IS the visit-to-be; `groupLengthOf` falls back to its
    // current duration, which is what it keeps as its own length.
    const members: Array<GroupRow & { status: string; resourceId: string }> = siblings.length
      ? siblings
      : [anchor];
    if (members.length + 1 > MAX_GROUP_MEMBERS)
      throw new Error(`a visit is capped at ${MAX_GROUP_MEMBERS} procedures`);
    const lead = sortGroupMembers(members)[0];
    if (!opts.overrideConflicts) await lockResourcesForWrite(tx, ctx.tenantId, [lead.resourceId]);

    const { window, stamps } = planGroupMerge(members, {
      // A placeholder stand-in for the row that does not exist yet: only its
      // DURATION reaches the math, and `planGroupMerge` appends its stamp last.
      id: '',
      startTime: new Date(0),
      endTime: new Date(et.length * MS_PER_MIN),
      metadata: null,
    });
    const newStamp = stamps[stamps.length - 1];
    const windowLength = Math.round((window.end.getTime() - window.start.getTime()) / MS_PER_MIN);

    const added = await insertVisitMemberInTx(
      tx,
      ctx,
      {
        eventTypeId: et.id,
        start: window.start,
        // ONE client per event: the anchor's identity, re-validated in-org by
        // `bookOccurrenceInTx` like any other booking's.
        partyId: anchor.partyId,
        crmContactId: anchor.crmContactId,
        attendeeName: anchor.attendeeName,
        attendeeEmail: anchor.attendeeEmail,
        attendeePhone: anchor.attendeePhone,
        kindId: et.kindId ?? anchor.kindId,
        source: 'internal',
        bypassRules: true,
        confirmedClosureIds: opts.confirmedClosureIds,
      },
      { groupId, seq: newStamp.seq, length: et.length },
      { start: window.start, windowLength },
      lead.resourceId,
      // A service added to a live visit follows it (pending stays pending); a
      // completed or cancelled visit does NOT pass its status on — the new
      // service has not been performed, and `completed` is what realises its
      // stock accrual, so it is born `accepted` and completed on its own.
      ACTIVE_STATUSES.includes(lead.status as (typeof ACTIVE_STATUSES)[number])
        ? lead.status
        : 'accepted',
    );

    // Every existing member onto the grown window, restamped (which also
    // normalises a legacy #369 group).
    for (const s of stamps) {
      if (s.id === '') continue;
      await writeGroupMember(
        tx,
        ctx,
        { id: s.id, start: window.start, end: window.end },
        { groupId, seq: s.seq, length: s.length },
      );
    }

    // ONE check for the grown window against non-members, the same call every
    // move and merge makes.
    if (!opts.overrideConflicts) {
      const conflicts = await findBookingConflicts(tx, ctx, {
        resourceId: lead.resourceId,
        start: window.start,
        end: window.end,
        excludeIds: [...members.map((m) => m.id), added.id],
        groupId,
      });
      if (conflicts.length) throw new BookingConflictError(conflictMessage(conflicts), conflicts);
    }

    return { added, groupId, members: members.length + 1 };
  });

  await accrueForBooking(ctx, row.added, null);
  return { groupId: row.groupId, booking: { id: row.added.id }, members: row.members };
}

/**
 * Remove a service from its event (the detail drawer's per-service delete) —
 * a HARD delete of that one `sched_bookings` row, gated by exactly the same
 * references `deleteBooking` refuses on, then the event re-laid around the gap:
 *
 * - window end shrinks by the removed service's own `groupLength` (never below
 *   `MIN_GROUP_WINDOW_MIN`), the survivors are re-seqed 0..n-1. Shrinking can't
 *   land on a third booking, so there is no conflict check.
 * - ONE survivor left ⇒ the container is DESTROYED: its group stamps are
 *   stripped and it goes back to its own duration ("a container event can't hold
 *   a single event").
 * - an UNGROUPED booking is plain `deleteBooking` semantics, same gate.
 *
 * Side-effect parity with `deleteBooking`: the audit row is its delete entry and
 * open accruals are released post-commit, fail-soft. `deleteBooking` emits no
 * hub event today, so neither does this.
 */
export async function removeServiceFromVisit(
  ctx: CoreCtx,
  memberId: string,
  confirmation: ClosureConfirmation = {},
): Promise<{ removed: string; groupId: string | null; destroyed: boolean }> {
  const out = await withOrgCore(ctx, async (tx) => {
    await lockVisitsOfInTx(tx, ctx, [memberId]);
    return removeServiceInTx(tx, ctx, memberId, confirmation);
  });
  // Post-commit, fail-soft — mirrors `deleteBooking`.
  try {
    await releaseAccruals(ctx, 'booking', memberId);
  } catch (e) {
    console.error('[scheduling] releaseAccruals failed (removal stands)', e);
  }
  return { removed: memberId, ...out };
}

/** The caller holds the visit (`lockVisitsOfInTx`), so no sale can claim the service after the
 *  reference check. `confirmation: null` asks nothing about closed times. */
async function removeServiceInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  memberId: string,
  confirmation: ClosureConfirmation | null,
): Promise<{ groupId: string | null; destroyed: boolean }> {
  const [row] = await tx
    .select({
      id: schedBookings.id,
      status: schedBookings.status,
      metadata: schedBookings.metadata,
      resourceId: schedBookings.resourceId,
      startTime: schedBookings.startTime,
      endTime: schedBookings.endTime,
    })
    .from(schedBookings)
    .where(and(eq(schedBookings.id, memberId), eq(schedBookings.orgId, ctx.tenantId)))
    .for('update');
  if (!row) throw new Error('booking not found');

  const references = (await collectBookingReferences(tx, ctx, [row.id])).get(row.id) ?? [];
  if (references.length) throw new BookingReferencedError(references);

  const groupId = groupIdOf(row.metadata);
  const visit = groupId ? await lockVisitInTx(tx, ctx, groupId, row.resourceId) : [];
  const members = visit.filter(isLiveMember);
  // I4: a visit always has ≥ 1 service. Computed BEFORE the delete — for an
  // ungrouped booking `members` is always `[]`, so `rest` is always `[]` too,
  // which refuses removing a single-service event's only service exactly the
  // same way (spec D9).
  const rest = sortGroupMembers(members.filter((m) => m.id !== row.id));
  if (rest.length === 0) throw new LastServiceError();

  // Planned products go with their booking row (`on delete cascade`): hand them to a service
  // that stays, before the delete. `rest` is live, unlike a cancelled first service. When the
  // visit ends here, a paid one goes with the booking its sale names (as in `ungroupBooking`).
  const visitIds = visit.map((m) => m.id);
  for (const from of new Set([visit[0].id, row.id]))
    await moveVisitProductsInTx(tx, ctx.tenantId, from, visitIds, (payer) =>
      payer && payer !== row.id && rest.length === 1 ? payer : rest[0].id,
    );

  await deleteBookingRowInTx(tx, ctx, row.id, row.status);
  if (!groupId) return { groupId: null, destroyed: false };

  // A cancelled member is not in `members` (CONFLICT_STATUSES only) and must
  // not be dragged into a re-lay either — it keeps whatever window it had.
  if (rest.length === 1) {
    const member = rest[0];
    const placement = {
      id: member.id,
      start: member.startTime,
      end: new Date(+member.startTime + groupLengthOf(member) * MS_PER_MIN),
    };
    if (confirmation && timeChanged(member, placement))
      await checkAgendaPlacement(tx, ctx.tenantId, [placement], confirmation);
    await writeGroupMember(tx, ctx, placement, null);
    return { groupId, destroyed: true };
  }

  const windowStart = Math.min(...rest.map((m) => m.startTime.getTime()));
  const windowEnd = Math.max(...rest.map((m) => m.endTime.getTime()));
  const end = Math.max(
    windowStart + MIN_GROUP_WINDOW_MIN * MS_PER_MIN,
    windowEnd - groupLengthOf(row) * MS_PER_MIN,
  );
  const window = { start: new Date(windowStart), end: new Date(end) };
  if (confirmation && rest.some((member) => timeChanged(member, window)))
    await checkAgendaPlacement(tx, ctx.tenantId, [window], confirmation);
  for (const [seq, m] of rest.entries())
    await writeGroupMember(
      tx,
      ctx,
      { id: m.id, ...window },
      { groupId, seq, length: groupLengthOf(m) },
    );
  // A cancelled service can still come first in the visit that stays.
  const [first] = await lockVisitInTx(tx, ctx, groupId, row.resourceId);
  if (first && first.id !== rest[0].id)
    await moveVisitProductsInTx(tx, ctx.tenantId, rest[0].id, visitIds, () => first.id);
  return { groupId, destroyed: false };
}

// ── Products on an event (spec 2026-10-10-hub-catalog-service-unification §Slice 4) ──

/** The visit's anchor — the lead (`groupSeq 0`), or the booking itself when
 *  it has no visit. Every product mutation below writes against this id
 *  regardless of which member `bookingId` names, mirroring `visitAnchorId`
 *  in `$lib/components/scheduling/visit.ts` — the client's own rule for the
 *  same write (services add/remove already resolve against `anchorId`
 *  client-side; this is the server-side equivalent for a direct API call).
 *  Locks the members, so a reorder cannot change the lead under the write. */
export async function resolveAnchorBookingId(
  tx: CoreTx,
  ctx: CoreCtx,
  bookingId: string,
): Promise<string> {
  const [row] = await tx
    .select({ metadata: schedBookings.metadata, resourceId: schedBookings.resourceId })
    .from(schedBookings)
    .where(and(eq(schedBookings.id, bookingId), eq(schedBookings.orgId, ctx.tenantId)))
    .limit(1);
  const groupId = row ? groupIdOf(row.metadata) : null;
  if (!groupId) return bookingId;
  const visit = await lockVisitInTx(tx, ctx, groupId, row!.resourceId);
  // It left the visit while this waited for the lock: the product goes with it.
  return visit.some((m) => m.id === bookingId) ? visit[0].id : bookingId;
}

/** Products on the event, keyed by its anchor. `eventIds` are every service of
 *  the event, which is where `productPayersInTx` looks for the sale. Fail-soft like every other
 *  money facet on the detail (`visitForBooking`, `ticketRefsForBookings`):
 *  POS being off or absent must not cost the operator the list, but CORRUPT
 *  stored money stays visible (`rethrowFinancialReadFailure`). */
export async function visitProductsForAnchor(
  ctx: CoreCtx,
  anchorId: string,
  eventIds: string[] = [anchorId],
): Promise<VisitProductLine[]> {
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .select({
        productId: schedBookingProducts.productId,
        qty: schedBookingProducts.qty,
        name: finProducts.name,
        unitPrice: finProducts.unitPrice,
      })
      .from(schedBookingProducts)
      .innerJoin(
        finProducts,
        and(
          eq(finProducts.id, schedBookingProducts.productId),
          eq(finProducts.orgId, ctx.tenantId),
        ),
      )
      .where(
        and(
          eq(schedBookingProducts.orgId, ctx.tenantId),
          eq(schedBookingProducts.bookingId, anchorId),
        ),
      )
      .orderBy(asc(finProducts.name));
    if (!rows.length) return [];
    const payers = await productPayersInTx(tx, ctx.tenantId, anchorId, eventIds);
    return rows.map((r) => ({
      productId: r.productId,
      name: r.name,
      unitPrice: catalogPrice(r.unitPrice),
      qty: Number(r.qty),
      paid: payers.has(r.productId),
    }));
  }).catch((e: unknown) => {
    rethrowFinancialReadFailure(e);
    console.error('[scheduling] visit products facet failed (detail stands)', e);
    return [] as VisitProductLine[];
  });
}

/**
 * Add a product to the event (spec D8), resolved to the visit's anchor.
 * Refuses an unknown/inactive/foreign product (400, same shape a bad
 * `addEventTypeId` gets) and a product already on the event (409-worthy,
 * surfaced as a plain 400 by `_handlers.ts` — use `setVisitProductQty` to
 * change its quantity instead of a silent upsert that could surprise a qty
 * the operator just set).
 */
export async function addProductToVisit(
  ctx: CoreCtx,
  bookingId: string,
  productId: string,
  qty = 1,
): Promise<void> {
  if (!(qty > 0)) throw new Error('qty must be greater than 0');
  await withOrgCore(ctx, async (tx) => {
    const anchorId = await resolveAnchorBookingId(tx, ctx, bookingId);
    const [product] = await tx
      .select({ id: finProducts.id })
      .from(finProducts)
      .where(
        and(
          eq(finProducts.id, productId),
          eq(finProducts.orgId, ctx.tenantId),
          eq(finProducts.active, true),
        ),
      )
      .limit(1);
    if (!product) throw new Error('product not found');
    try {
      await tx
        .insert(schedBookingProducts)
        .values({ orgId: ctx.tenantId, bookingId: anchorId, productId, qty: String(qty) });
    } catch (e) {
      if (isUniqueViolation(e)) throw new Error('product already on this event');
      throw e;
    }
  });
}

/** Remove a product from the event (idempotent — a missing row is a no-op,
 *  same convention `deleteEventKind` uses for a foreign/missing id). */
export async function removeProductFromVisit(
  ctx: CoreCtx,
  bookingId: string,
  productId: string,
): Promise<void> {
  await withOrgCore(ctx, async (tx) => {
    const anchorId = await resolveAnchorBookingId(tx, ctx, bookingId);
    await tx
      .delete(schedBookingProducts)
      .where(
        and(
          eq(schedBookingProducts.orgId, ctx.tenantId),
          eq(schedBookingProducts.bookingId, anchorId),
          eq(schedBookingProducts.productId, productId),
        ),
      );
  });
}

export async function setVisitProductQty(
  ctx: CoreCtx,
  bookingId: string,
  productId: string,
  qty: number,
): Promise<void> {
  if (!(qty > 0)) throw new Error('qty must be greater than 0');
  const rows = await withOrgCore(ctx, async (tx) => {
    const anchorId = await resolveAnchorBookingId(tx, ctx, bookingId);
    return tx
      .update(schedBookingProducts)
      .set({ qty: String(qty), updatedAt: new Date() })
      .where(
        and(
          eq(schedBookingProducts.orgId, ctx.tenantId),
          eq(schedBookingProducts.bookingId, anchorId),
          eq(schedBookingProducts.productId, productId),
        ),
      )
      .returning({ id: schedBookingProducts.id });
  });
  if (!rows.length) throw new Error('product not found on this event');
}

export interface UpdateBookingInput {
  title?: string | null;
  notes?: string | null;
  crmContactId?: string | null;
  partyId?: string | null;
  eventTypeId?: string;
  productId?: string | null;
  resourceId?: string;
  kindId?: string | null;
  attendeeName?: string | null;
  attendeeEmail?: string | null;
  attendeePhone?: string | null;
  /** Soft bridge to fin_invoices (spec S6); null clears it. Never mandatory. */
  invoiceId?: string | null;
  /** Shallow-merged into the row's existing metadata object. */
  metadata?: Record<string, unknown>;
}

/**
 * General edit of an existing booking (spec S5): title/notes/contact/service/
 * product/resource/kind/attendee fields. A `resourceId` change is delegated to
 * `rescheduleBooking` (same start/end) so the conflict policy owned by
 * `findBookingConflicts` has one implementation; the calendar's drag/resize keeps
 * going through `rescheduleBooking` directly when the time changes too.
 */
export async function updateBooking(
  ctx: CoreCtx,
  id: string,
  patch: UpdateBookingInput,
): Promise<SchedBooking> {
  return withOrgCore(ctx, async (tx) =>
    updateBookingInTx(tx, ctx, id, patch, await serviceEditGate(tx, ctx, patch)),
  );
}

export class BookingServiceCorrectionRequiredError extends Error {
  readonly code = 'use_service_correction';
  constructor() {
    super('Usa Corregir servicio para cambiar el servicio de esta cita.');
    this.name = 'BookingServiceCorrectionRequiredError';
  }
}

function serviceEditGate(tx: CoreTx, ctx: CoreCtx, patch: UpdateBookingInput) {
  // Stock and authority must precede booking rows. A correction and a normal
  // editor can both take these locks, so never acquire them after FOR UPDATE.
  return patch.eventTypeId !== undefined || patch.productId !== undefined
    ? lockStockWrite(tx, ctx)
    : null;
}

async function clientOwnsPlanInTx(
  tx: CoreTx,
  orgId: string,
  planId: string,
  { partyId, crmContactId }: { partyId: string | null; crmContactId: string | null },
  /** `lock: false` when the appointment row is already locked: that lock comes after this one. */
  options: { lock?: boolean } = {},
): Promise<boolean> {
  if (!partyId && !crmContactId) return false;
  const identity = await resolveWalletIdentity(
    tx,
    orgId,
    partyId ? { partyId } : { crmContactId },
    options,
  ).catch((error: unknown) => {
    if (error instanceof PosError && error.code === 'wallet_identity_unavailable') return null;
    throw error;
  });
  if (!identity) return false;
  const [plan] = await tx
    .select({ id: posPaymentPlans.id })
    .from(posPaymentPlans)
    .where(
      and(
        eq(posPaymentPlans.id, planId),
        eq(posPaymentPlans.orgId, orgId),
        walletOwnedPredicate(orgId, identity, posPaymentPlans),
      ),
    )
    .limit(1);
  return Boolean(plan);
}

async function updateBookingInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  patch: UpdateBookingInput,
  stockGuard: StockWriteGuard | null,
): Promise<SchedBooking> {
  const [existing] = await tx
    .select()
    .from(schedBookings)
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
    .limit(1)
    .for('update');
  if (!existing) throw new Error('booking not found');

  const eventTypeChanged =
    patch.eventTypeId !== undefined && patch.eventTypeId !== existing.eventTypeId;
  const productChanged = patch.productId !== undefined && patch.productId !== existing.productId;
  if (existing.status === RETIRED_SERVICE_STATUS)
    throw new BookingTransitionError(existing.status, 'edited');
  if ((eventTypeChanged || productChanged) && !isLiveBookingStatus(existing.status))
    throw new BookingServiceCorrectionRequiredError();

  const resourceChanged =
    patch.resourceId !== undefined && patch.resourceId !== existing.resourceId;
  if (resourceChanged) {
    // Same start/end — this is a reassignment, not a move. Reuses the
    // reschedule path's active-resource + buffer-padded overlap checks
    // (throws BookingConflictError on a clash) instead of duplicating them.
    await rescheduleBookingInTx(tx, ctx, id, {
      start: existing.startTime,
      end: existing.endTime,
      resourceId: patch.resourceId!,
    });
  }

  // A service (event type) change snapshots that service's product onto the
  // booking, same rule createBooking uses — unless the caller passed an
  // explicit productId of its own.
  let productId = patch.productId;
  if (eventTypeChanged) {
    const [et] = await tx
      .select({ productId: schedEventTypes.productId })
      .from(schedEventTypes)
      .where(
        and(
          eq(schedEventTypes.id, patch.eventTypeId!),
          eq(schedEventTypes.orgId, ctx.tenantId),
          eq(schedEventTypes.active, true),
        ),
      )
      .limit(1);
    if (!et) throw new Error('invalid eventTypeId');
    if (productId === undefined) productId = et.productId;
  }

  if (stockGuard && (eventTypeChanged || productChanged)) {
    // The ordinary editor may replace the reservation of an unpaid live
    // booking. Money or a posted/draft stock movement needs an explicit plan.
    if (
      existing.invoiceId ||
      existing.packageGrantId ||
      existing.paymentPlanId ||
      saleOwnsStockOf(existing.metadata) ||
      (await chargingSaleInTx(tx, ctx.tenantId, id)) ||
      // A paid line that is not linked yet still pays for this visit (spec 149).
      (await unlinkedServiceChargesInTx(tx, ctx.tenantId, existing, existing.startTime)).length ===
        1
    )
      throw new BookingServiceCorrectionRequiredError();
    if (existing.productId || productId) {
      if (productId != null && productId !== existing.productId) {
        const [service] = await tx
          .select({ id: finProducts.id })
          .from(finProducts)
          .where(
            and(
              eq(finProducts.orgId, ctx.tenantId),
              eq(finProducts.id, productId),
              eq(finProducts.active, true),
              eq(finProducts.kind, 'service'),
            ),
          );
        if (!service) throw new Error('invalid productId');
      }
      if (
        (await findEntryBySourceInTx(tx, ctx, 'booking', id)) ||
        (await readBookingStockMarksInTx(tx, ctx.tenantId, id)).shortage
      )
        throw new BookingServiceCorrectionRequiredError();
      const [stockModule] = await tx
        .select({ enabled: appModules.enabled })
        .from(appModules)
        .where(and(eq(appModules.orgId, ctx.tenantId), eq(appModules.moduleId, 'stock')));
      const reservation =
        stockModule?.enabled === false
          ? []
          : await planBookingReservationInTx(tx, ctx, {
              bookingId: id,
              productId: productId === undefined ? existing.productId : productId,
            });
      await replaceOpenBookingReservationInTx(tx, ctx, stockGuard, id, reservation);
    }
  }

  // A client-supplied crmContactId must belong to this org (same guard
  // createBooking applies) — never trusted verbatim.
  if (patch.crmContactId) {
    const [hit] = await tx
      .select({ id: crmContacts.id })
      .from(crmContacts)
      .where(and(eq(crmContacts.id, patch.crmContactId), eq(crmContacts.orgId, ctx.tenantId)))
      .limit(1);
    if (!hit) throw new Error('invalid crmContactId');
  }
  if (patch.kindId) await assertOrgEventKind(tx, ctx.tenantId, patch.kindId);
  // A client-supplied invoiceId must belong to this org — soft ref, no FK,
  // so nothing else enforces it (spec S6).
  if (patch.invoiceId) {
    const [hit] = await tx
      .select({ id: finInvoices.id })
      .from(finInvoices)
      .where(and(eq(finInvoices.id, patch.invoiceId), eq(finInvoices.orgId, ctx.tenantId)))
      .limit(1);
    if (!hit) throw new Error('invalid invoiceId');
  }

  const set: Record<string, unknown> = { updatedAt: new Date() };
  const changes: FieldChange[] = [];
  const setField = (field: string, value: unknown, oldValue: unknown) => {
    if (value === (oldValue ?? null)) return;
    set[field] = value;
    changes.push({ field, label: field, old: oldValue ?? null, new: value });
  };
  if (patch.title !== undefined) setField('title', patch.title, existing.title);
  if (patch.notes !== undefined) setField('notes', patch.notes, existing.notes);
  if (patch.crmContactId !== undefined)
    setField('crmContactId', patch.crmContactId, existing.crmContactId);
  if (patch.partyId !== undefined) setField('partyId', patch.partyId, existing.partyId);
  if (existing.paymentPlanId && ('partyId' in set || 'crmContactId' in set)) {
    const client = {
      partyId: patch.partyId === undefined ? existing.partyId : patch.partyId,
      crmContactId: patch.crmContactId === undefined ? existing.crmContactId : patch.crmContactId,
    };
    // A plan may fund a visit without a client, never one of another client.
    if (
      (client.partyId || client.crmContactId) &&
      !(await clientOwnsPlanInTx(tx, ctx.tenantId, existing.paymentPlanId, client, { lock: false }))
    ) {
      setField('paymentPlanId', null, existing.paymentPlanId);
      await tx
        .update(posPaymentPlans)
        .set({ bookingId: null })
        .where(and(eq(posPaymentPlans.orgId, ctx.tenantId), eq(posPaymentPlans.bookingId, id)));
    }
  }
  if (patch.eventTypeId !== undefined)
    setField('eventTypeId', patch.eventTypeId, existing.eventTypeId);
  if (productId !== undefined) setField('productId', productId, existing.productId);
  if (patch.kindId !== undefined) setField('kindId', patch.kindId, existing.kindId);
  if (patch.attendeeName !== undefined)
    setField('attendeeName', patch.attendeeName, existing.attendeeName);
  if (patch.attendeeEmail !== undefined)
    setField('attendeeEmail', patch.attendeeEmail, existing.attendeeEmail);
  if (patch.attendeePhone !== undefined)
    setField('attendeePhone', patch.attendeePhone, existing.attendeePhone);
  if (patch.invoiceId !== undefined) setField('invoiceId', patch.invoiceId, existing.invoiceId);
  if (patch.metadata !== undefined) {
    const metadata = editableBookingMetadata(patch.metadata);
    if (Object.keys(metadata).length) {
      set.metadata = sql`coalesce(${schedBookings.metadata}, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb`;
      changes.push({ field: 'metadata', label: 'metadata', old: null, new: metadata });
    }
  }
  if (resourceChanged)
    changes.push({
      field: 'resourceId',
      label: 'resourceId',
      old: existing.resourceId,
      new: patch.resourceId,
    });

  if (Object.keys(set).length > 1) {
    await tx
      .update(schedBookings)
      .set(set)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)));
  }
  if (changes.length) {
    await recordAuditInTx(tx, ctx, {
      refType: 'sched_booking',
      refId: id,
      op: 'update',
      changes,
      actor: { id: ctx.profileId ?? null, name: null },
    });
  }
  const [row] = await tx
    .select()
    .from(schedBookings)
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
    .limit(1);
  if (!row) throw new Error('booking not found');
  return row;
}

export type BookingPatch = UpdateBookingInput &
  ClosureConfirmation & {
    start?: Date;
    end?: Date;
    status?: string;
    /** Land a clashing move anyway — the calendar's "Move anyway". */
    overrideConflicts?: boolean;
    /** Custom-column writes committed with this patch (`recordId` = `id`). */
    properties?: BookingPropertyWrite[];
  } & StatusChangeOpts;

/** Apply a complete PATCH in one transaction; failure rolls back every field.
 * Stock accrual release happens only after that transaction commits. */
export async function patchBooking(
  ctx: CoreCtx,
  id: string,
  patch: BookingPatch,
): Promise<SchedBooking> {
  const row = await withOrgCore(ctx, (tx) => patchBookingInTx(tx, ctx, id, patch));
  // Durable admission occurs inside setBookingStatusInTx. This is only the
  // existing fail-soft fast path; the job worker recovers an interrupted call.
  if (patch.status !== undefined && RELEASING.has(patch.status)) {
    try {
      await releaseAccruals(ctx, 'booking', id);
    } catch (e) {
      console.error('[scheduling] releaseAccruals failed (status change stands)', e);
    }
  }
  return row;
}

/** `patchBooking`'s writes inside the caller's transaction (no post-commit
 *  release): the booking row lock, reschedule, fields, custom columns, status. */
export async function patchBookingInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  patch: BookingPatch,
  /** The caller's stock gate when it already holds one (completion); else taken here. */
  stockGuard?: StockWriteGuard | null,
): Promise<SchedBooking> {
  if ((patch.start === undefined) !== (patch.end === undefined))
    throw new Error('start and end must be provided together');
  if (patch.status !== undefined && !SETTABLE.has(patch.status))
    throw new Error(`invalid status: ${patch.status}`);
  const guard = stockGuard ?? (await serviceEditGate(tx, ctx, patch));
  // Lock before any component write so concurrent PATCHes cannot interleave.
  const [existing] = await tx
    .select({ id: schedBookings.id, status: schedBookings.status })
    .from(schedBookings)
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
    .limit(1)
    .for('update');
  if (!existing) throw new Error('booking not found');
  if (patch.start && patch.end) {
    await rescheduleBookingInTx(tx, ctx, id, {
      start: patch.start,
      end: patch.end,
      resourceId: patch.resourceId,
      overrideConflicts: patch.overrideConflicts,
      confirmedClosureIds: patch.confirmedClosureIds,
    });
  }
  const updated = await updateBookingInTx(
    tx,
    ctx,
    id,
    { ...patch, resourceId: patch.start ? undefined : patch.resourceId },
    guard,
  );
  // After the conflict checks above, before commit: a refused value (version,
  // archived option/property) rolls the reschedule back with it.
  await writeBookingProperties(tx, ctx, patch.properties, [id]);
  if (patch.status === undefined) return updated;
  // The status owner, so the general editor gets the same final-status
  // guard, log row, session hand-back and paid-line release (FR-010).
  await setBookingStatusInTx(tx, ctx, id, patch.status, patch);
  const [result] = await tx
    .select()
    .from(schedBookings)
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
    .limit(1);
  if (!result) throw new Error('booking not found');
  return result;
}

/** Thrown by `deleteBooking` when the booking is still referenced elsewhere
 *  (a POS ticket line, a sales order, or a realized stock accrual) — the UI
 *  offers "cancel instead" for these. */
export class BookingReferencedError extends Error {
  references: VisitReference[];
  constructor(references: VisitReference[]) {
    super(`booking is referenced by: ${references.join(', ')}`);
    this.name = 'BookingReferencedError';
    this.references = references;
  }
}

/** Spec I4: a visit always has at least one service. Thrown by
 *  `removeServiceFromVisit` instead of letting the event's last service be
 *  removed — `_handlers.ts` maps this to 409 `last_service`. */
export class LastServiceError extends Error {
  constructor() {
    super('a visit must keep at least one service');
    this.name = 'LastServiceError';
  }
}

export { DuplicateVisitProductError };

/**
 * What still points at these bookings, in BULK (five queries for any number of
 * ids, never three per id) — the one definition of "cannot be hard-deleted",
 * shared by `deleteBooking`, `removeServiceFromVisit` and the detail drawer's
 * per-service `referenced` badge. Every requested id is present in the map, with
 * an empty list when nothing references it.
 *
 * TODO(handoff): a realized accrual is counted via (source, source_id, status);
 * there is no composite index for it, so this is a plain index scan on
 * `stk_accruals` per call. Fine at a visit's 8 ids, worth an index if a bulk
 * caller ever passes hundreds.
 */
async function collectBookingReferences(
  tx: CoreTx,
  ctx: CoreCtx,
  ids: string[],
): Promise<Map<string, VisitReference[]>> {
  const out = new Map<string, VisitReference[]>(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const mark = (id: string | null, ref: VisitReference) => {
    const list = id ? out.get(id) : undefined;
    if (list && !list.includes(ref)) list.push(ref);
  };
  // Same three routes, in the same order, `deleteBooking` has always checked.
  const tickets = await tx
    .select({ bookingId: posTicketLines.bookingId })
    .from(posTicketLines)
    .where(and(eq(posTicketLines.orgId, ctx.tenantId), inArray(posTicketLines.bookingId, ids)));
  for (const r of tickets) mark(r.bookingId, 'ticket');
  const orders = await tx
    .select({ bookingId: salesOrders.sourceBookingId })
    .from(salesOrders)
    .where(and(eq(salesOrders.orgId, ctx.tenantId), inArray(salesOrders.sourceBookingId, ids)));
  for (const r of orders) mark(r.bookingId, 'order');
  const accruals = await tx
    .select({ bookingId: stkAccruals.sourceId })
    .from(stkAccruals)
    .where(
      and(
        eq(stkAccruals.orgId, ctx.tenantId),
        eq(stkAccruals.source, 'booking'),
        inArray(stkAccruals.sourceId, ids),
        eq(stkAccruals.status, 'realized'),
      ),
    );
  for (const r of accruals) mark(r.bookingId, 'accrual');
  // Spec 139: reconfirmation cases/events point at the booking with ON DELETE RESTRICT, so they
  // must refuse here ("cancel instead") instead of surfacing a raw 23503.
  const cases = await tx
    .select({ bookingId: schedReconfirmCases.bookingId })
    .from(schedReconfirmCases)
    .where(
      and(eq(schedReconfirmCases.orgId, ctx.tenantId), inArray(schedReconfirmCases.bookingId, ids)),
    );
  for (const r of cases) mark(r.bookingId, 'reconfirm');
  const events = await tx
    .select({ bookingId: schedReconfirmEvents.bookingId })
    .from(schedReconfirmEvents)
    .where(
      and(
        eq(schedReconfirmEvents.orgId, ctx.tenantId),
        inArray(schedReconfirmEvents.bookingId, ids),
      ),
    );
  for (const r of events) mark(r.bookingId, 'reconfirm');
  return out;
}

/** The row-level half of `deleteBooking`: tag links, reminders, the audit entry
 *  and the booking row itself, inside the caller's transaction. The reference
 *  gate and the post-commit `releaseAccruals` stay with the callers — shared
 *  with `removeServiceFromVisit`, which deletes one service of an event. */
async function deleteBookingRowInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  status: string,
): Promise<void> {
  await tx
    .delete(tagLinks)
    .where(
      and(
        eq(tagLinks.orgId, ctx.tenantId),
        eq(tagLinks.entityKind, 'booking'),
        eq(tagLinks.entityId, id),
      ),
    );
  // The canonical notification migration enforces booking_id ON DELETE CASCADE.
  // Keep this org-scoped cleanup as a harmless defense for older installations
  // whose reminder catalog predates that reconciler.
  await tx
    .delete(schedReminders)
    .where(and(eq(schedReminders.orgId, ctx.tenantId), eq(schedReminders.bookingId, id)));
  // TODO(handoff): when attachment_links (spec S1) lands, delete this
  // booking's rows there too — this slice predates attachments, so none
  // can exist yet.
  await recordAuditInTx(tx, ctx, {
    refType: 'sched_booking',
    refId: id,
    op: 'delete',
    changes: [{ field: 'status', label: 'status', old: status, new: 'deleted' }],
    actor: { id: ctx.profileId ?? null, name: null },
  });
  await tx
    .delete(schedBookings)
    .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)));
  await admitStockWorkInTx(
    tx,
    ctx,
    { source: 'booking', sourceId: id },
    { kind: 'booking_release' },
  );
}

/**
 * Hard delete (spec S5) — only when nothing downstream points at this
 * booking. Open (not yet realized) accruals are released exactly like a
 * cancel does, post-commit and fail-soft, never blocking the delete itself.
 */
export async function deleteBooking(ctx: CoreCtx, id: string): Promise<void> {
  await withOrgCore(ctx, async (tx) => {
    await lockVisitsOfInTx(tx, ctx, [id]);
    const [existing] = await tx
      .select({
        id: schedBookings.id,
        status: schedBookings.status,
        metadata: schedBookings.metadata,
        resourceId: schedBookings.resourceId,
      })
      .from(schedBookings)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1)
      .for('update');
    if (!existing) throw new Error('booking not found');
    if (existing.status === RETIRED_SERVICE_STATUS)
      throw new BookingTransitionError(existing.status, 'deleted');

    const groupId = groupIdOf(existing.metadata);
    const others = groupId
      ? (await lockVisitInTx(tx, ctx, groupId, existing.resourceId)).filter((m) => m.id !== id)
      : [];
    // One service of a visit that goes on: the same removal as in the drawer. It only frees
    // time, and this delete never asked about closed times.
    if (isLiveMember(existing) && others.some(isLiveMember)) {
      await removeServiceInTx(tx, ctx, id, null);
      return;
    }

    const references = (await collectBookingReferences(tx, ctx, [id])).get(id) ?? [];
    if (references.length) throw new BookingReferencedError(references);
    // A cancelled service leaves the order and the times of the others alone.
    if (!isLiveMember(existing) && others.length)
      await moveVisitProductsInTx(
        tx,
        ctx.tenantId,
        id,
        [id, ...others.map((m) => m.id)],
        () => others[0].id,
      );

    await deleteBookingRowInTx(tx, ctx, id, existing.status);
  });
  // Post-commit, fail-soft — mirrors setBookingStatus's release-on-cancel path.
  try {
    await releaseAccruals(ctx, 'booking', id);
  } catch (e) {
    console.error('[scheduling] releaseAccruals failed (delete stands)', e);
  }
}

export interface InvoiceBookingRow {
  id: string;
  title: string | null;
  startTime: Date;
  endTime: Date;
  status: string;
  resourceName: string;
  /** 'explicit' = booking.invoice_id points here; 'ticket' = reached only via
   *  a POS ticket line's booking, transitively (spec S6). */
  via: 'explicit' | 'ticket';
}

/**
 * Bookings linked to one invoice (spec S6, invoice detail page) — the
 * explicit `sched_bookings.invoice_id` route unioned with the transitive
 * route through a reconciled POS ticket (`pos_tickets.invoice_provider_ref`
 * matches this invoice's `provider_ref`) whose lines carry a booking. An
 * explicit link always wins the `via` label when a booking has both.
 */
export async function listBookingsForInvoice(
  ctx: CoreCtx,
  invoiceId: string,
): Promise<InvoiceBookingRow[]> {
  return withOrgCore(ctx, async (tx) => {
    const [invoice] = await tx
      .select({ providerRef: finInvoices.providerRef })
      .from(finInvoices)
      .where(and(eq(finInvoices.id, invoiceId), eq(finInvoices.orgId, ctx.tenantId)))
      .limit(1);
    if (!invoice) return [];

    const cols = {
      id: schedBookings.id,
      title: schedBookings.title,
      startTime: schedBookings.startTime,
      endTime: schedBookings.endTime,
      status: schedBookings.status,
      resourceName: schedResources.name,
    };

    const explicit = await tx
      .select(cols)
      .from(schedBookings)
      .innerJoin(schedResources, eq(schedResources.id, schedBookings.resourceId))
      .where(and(eq(schedBookings.orgId, ctx.tenantId), eq(schedBookings.invoiceId, invoiceId)));

    const ticketDerived = invoice.providerRef
      ? await tx
          .select(cols)
          .from(posTicketLines)
          .innerJoin(posTickets, eq(posTickets.id, posTicketLines.ticketId))
          .innerJoin(schedBookings, eq(schedBookings.id, posTicketLines.bookingId))
          .innerJoin(schedResources, eq(schedResources.id, schedBookings.resourceId))
          .where(
            and(
              eq(posTicketLines.orgId, ctx.tenantId),
              eq(posTickets.invoiceProviderRef, invoice.providerRef),
              isNotNull(posTicketLines.bookingId),
            ),
          )
      : [];

    const byId = new Map<string, InvoiceBookingRow>();
    for (const r of explicit) byId.set(r.id, { ...r, via: 'explicit' });
    for (const r of ticketDerived) if (!byId.has(r.id)) byId.set(r.id, { ...r, via: 'ticket' });
    return [...byId.values()].sort((a, b) => b.startTime.getTime() - a.startTime.getTime());
  });
}

/** One occurrence of the same series, as the drawer lists them. */
export interface BookingSeriesSibling {
  id: string;
  seriesIndex: number | null;
  startTime: Date;
  endTime: Date;
  status: string;
}

/** Everything the booking detail drawer renders (spec §4.1). */
export interface BookingDetail {
  booking: SchedBooking;
  eventType: SchedEventType | null;
  resource: SchedResource | null;
  contact: { id: string; displayName: string | null; partyId: string | null } | null;
  /** Oldest first; the first row (fromStatus null) is the creation.
   *  `changedByName` is the actor's profile display name (email fallback),
   *  resolved on read — a bare uuid is worse than no actor at all. */
  statusHistory: (SchedBookingStatusLog & { changedByName: string | null })[];
  /** The package session this booking drew, with sessionsRemaining. */
  grant: GrantView | null;
  /** The instalment plan funding it, with paidToDate / remaining. */
  plan: PlanDetail | null;
  /** Null unless the booking belongs to a series. `occurrences` INCLUDES this
   *  booking, ordered by seriesIndex. */
  series: {
    seriesId: string;
    index: number | null;
    total: number;
    occurrences: BookingSeriesSibling[];
  } | null;
  /** Open/realized/released rollup of this booking's stock accruals. */
  accrual: AccrualSourceSummary | null;
  /** The event's services that completed short of a supply and wait for a person. */
  stockShortages: { bookingId: string; items: ShortageItem[] }[];
  /** POS tickets that charged this EVENT (`pos_ticket_lines.booking_id` of this
   *  booking, or of every member when it belongs to a visit), newest first —
   *  the "was it paid?" answer. Empty when unpaid or POS off. */
  tickets: BookingTicketRef[];
  /** Own event tags + the client's CRM tags + the service's catalog tags (read-only there). */
  tags: { own: CalTag[]; contact: CalTag[]; service: CalTag[] };
  /** The services of the event this booking belongs to (null when it is the
   *  only service — a single-service event). See `$lib/components/scheduling/visit`. */
  visit: BookingVisit | null;
  /** The event's PRODUCT lines (spec Slice 4) — always keyed by the visit's
   *  anchor, regardless of which member `booking` is. Empty, never null:
   *  an event with no products is the common case, not an absent facet. */
  products: VisitProductLine[];
  /** Catalog price of an UNGROUPED booking's service (`visit` is null): its own
   *  `productId` wins over the event type's, active products only. Null for a
   *  grouped booking (members carry their own `price`), no product or an
   *  inactive one. Lets the client's fallback row apply the price-0 rule. */
  unitPrice: number | null;
  /** Spec 139: the reminder follow-up of this event (latest case, an open one first), masked like the
   *  attendee fields. Null when no client ever answered "no" to a reminder. */
  reconfirm: ReconfirmCaseView | null;
}

export interface BookingTicketRef {
  ticketId: string;
  humanId: string | null;
  submittedAt: Date | null;
  status: string;
  currency: string;
  /** What THIS EVENT's lines on the ticket charged, summed (the drawer's "paid"
   *  figure) — the booking's own line when it is a single-service event. */
  lineTotal: string;
  /** Ticket-level money — strings, as the numeric columns come back. */
  subtotal: string;
  discount: string;
  total: string;
  note: string | null;
  /** How the ticket was settled, oldest first. */
  payments: { method: string; amount: string }[];
  /** Descriptions of the ticket's OTHER lines — what else the customer bought
   *  on the same ticket. Excludes every line of THIS event — a sibling service
   *  of the same appointment was not "also bought". */
  otherLines: string[];
  /** Every line on the ticket, this booking's included. */
  lineCount: number;
  /** Latest SUNAT document for the ticket (an accepted one wins over a newer
   *  pending/rejected attempt), or null when nothing was emitted. */
  emission: { docType: string; serie: string; correlativo: number; status: string } | null;
  /** Who rang it up, resolved through `profiles` like `statusHistory` actors. */
  createdByName: string | null;
  /** `fin_invoices.id` once the ticket is bridged (`invoice_provider_ref`). */
  invoiceId: string | null;
}

/**
 * The services of the event `booking` belongs to — the drawer's visit facet.
 *
 * Members are every row sharing `metadata->>'groupId'` on the SAME resource, of
 * ANY status (a cancelled service keeps rendering, struck through, exactly as
 * `reorderVisit` keeps restamping it) in `sortGroupMembers` order. Per member:
 * its own minutes (`groupLength`, never the shared window), whether a non-void
 * POS ticket line charged it, and what still points at it — the same triple
 * `deleteBooking` refuses on, so the UI can grey the remove action instead of
 * discovering the 409.
 *
 * The money per member — what it is worth (`price`), what was actually charged
 * for it (`paidAmount` / `ticketIds`) and how it is settled (`funding`) — is ONE
 * bulk query each for the whole visit, and is fail-soft the same way `tickets`
 * is: POS/stock being off or absent must not cost the operator the list of
 * services, but CORRUPT stored money stays visible (`rethrowFinancialReadFailure`).
 *
 * TODO(handoff): `paidAmount` sums every non-void line of the member regardless
 * of the charging ticket's currency, and `currency` is the NEWEST of those
 * tickets. One org has one POS currency (`requirePosCurrency` checks every sale
 * against `pos_settings`), so this only misreports a member charged twice across
 * an org currency change. Bucket per currency if that ever becomes real — the
 * wire type is per-member precisely so the client never sums across currencies.
 *
 * TODO(handoff): there is no expression index on `sched_bookings
 * (org_id, (metadata->>'groupId'))`, so this member lookup — like
 * `selectGroupMembers` and `reorderVisit`, which have always read the group the
 * same way — is a filtered scan of the org's bookings. Acceptable while a visit
 * is opened one drawer at a time; add the index (no schema change ships with
 * this slice) if the drawer or a visit-wide list ever shows up in slow queries.
 */
async function visitForBooking(ctx: CoreCtx, booking: SchedBooking): Promise<BookingVisit | null> {
  const groupId = groupIdOf(booking.metadata);
  if (!groupId) return null;
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .select({
        id: schedBookings.id,
        title: schedBookings.title,
        startTime: schedBookings.startTime,
        endTime: schedBookings.endTime,
        metadata: schedBookings.metadata,
        status: schedBookings.status,
        eventTypeId: schedBookings.eventTypeId,
        productId: schedBookings.productId,
        packageGrantId: schedBookings.packageGrantId,
        paymentPlanId: schedBookings.paymentPlanId,
      })
      .from(schedBookings)
      .where(
        and(
          eq(schedBookings.orgId, ctx.tenantId),
          sql`${schedBookings.metadata} ->> 'groupId' = ${groupId}`,
          eq(schedBookings.resourceId, booking.resourceId),
        ),
      );
    if (!rows.length) return null;
    const retiredRows = rows.filter((row) => row.status === RETIRED_SERVICE_STATUS);
    const retired = retiredRows.length
      ? (
          await tx
            .selectDistinctOn([stkCorrections.sourceId], {
              bookingId: stkCorrections.sourceId,
              receiptId: stkCorrections.id,
            })
            .from(stkCorrections)
            .where(
              and(
                eq(stkCorrections.orgId, ctx.tenantId),
                eq(stkCorrections.kind, 'booking_service'),
                eq(stkCorrections.sourceType, 'sched_booking'),
                inArray(
                  stkCorrections.sourceId,
                  retiredRows.map((row) => row.id),
                ),
                sql`${stkCorrections.after}->>'mode' = 'adopt'`,
              ),
            )
            .orderBy(stkCorrections.sourceId, desc(stkCorrections.appliedAt))
        ).map((row) => ({
          ...row,
          title: retiredRows.find((old) => old.id === row.bookingId)?.title ?? null,
        }))
      : [];
    const ordered = sortGroupMembers(rows.filter((row) => row.status !== RETIRED_SERVICE_STATUS));
    const ids = ordered.map((m) => m.id);
    const services = new Map(
      (
        await tx
          .select({
            id: schedEventTypes.id,
            title: schedEventTypes.title,
            productId: schedEventTypes.productId,
          })
          .from(schedEventTypes)
          .where(
            and(
              eq(schedEventTypes.orgId, ctx.tenantId),
              inArray(schedEventTypes.id, [...new Set(ordered.map((m) => m.eventTypeId))]),
            ),
          )
      ).map((r) => [r.id, r]),
    );
    /** The booking's own product snapshot wins over its event type's. */
    const productOf = (m: (typeof ordered)[number]): string | null =>
      m.productId ?? services.get(m.eventTypeId)?.productId ?? null;

    const money = new Map<string, { minor: bigint; currency: string | null; ticketIds: string[] }>(
      ids.map((id) => [id, { minor: 0n, currency: null, ticketIds: [] }]),
    );
    let references = new Map<string, VisitReference[]>();
    let prices = new Map<string, number | null>();
    let orgCurrency: string | null = null;
    try {
      const lines = await tx
        .select({
          bookingId: posTicketLines.bookingId,
          ticketId: posTicketLines.ticketId,
          total: posTicketLines.total,
          currency: posTickets.currency,
        })
        .from(posTicketLines)
        .innerJoin(posTickets, eq(posTickets.id, posTicketLines.ticketId))
        .where(
          and(
            eq(posTicketLines.orgId, ctx.tenantId),
            inArray(posTicketLines.bookingId, ids),
            // A voided ticket un-charges its lines (`pos-accounts.service` reads
            // paid-to-date the same way, legacy 'voided' included).
            notInArray(sql<string>`${posTickets.status}`, ['void', 'voided']),
          ),
        )
        // Newest ticket first — `ticketIds` and `currency` both follow this order.
        .orderBy(desc(posTickets.submittedAt));
      for (const line of lines) {
        const bucket = line.bookingId ? money.get(line.bookingId) : undefined;
        if (!bucket) continue;
        bucket.minor += storedMoneyMinor(line.total);
        bucket.currency ??= requirePosCurrency(line.currency);
        if (!bucket.ticketIds.includes(line.ticketId)) bucket.ticketIds.push(line.ticketId);
      }
      references = await collectBookingReferences(tx, ctx, ids);
      const productIds = [...new Set(ordered.map(productOf).filter(Boolean))] as string[];
      prices = productIds.length
        ? new Map(
            (
              await tx
                .select({ id: finProducts.id, unitPrice: finProducts.unitPrice })
                .from(finProducts)
                .where(
                  and(
                    eq(finProducts.orgId, ctx.tenantId),
                    inArray(finProducts.id, productIds),
                    eq(finProducts.active, true),
                  ),
                )
            ).map((r) => [r.id, catalogPrice(r.unitPrice)]),
          )
        : prices;
      orgCurrency = await getPosCurrencyInTx(tx, ctx.tenantId);
    } catch (e) {
      rethrowFinancialReadFailure(e);
      console.error('[scheduling] visit money facet failed (services stand)', e);
    }

    const members: VisitMember[] = ordered.map((m, i) => {
      const charged = money.get(m.id) ?? { minor: 0n, currency: null, ticketIds: [] };
      const price = prices.get(productOf(m) ?? '') ?? null;
      const paidAmount = storedMinorNumber(charged.minor);
      return {
        id: m.id,
        seq: groupSeqOf(m.metadata) ?? i,
        eventTypeId: m.eventTypeId,
        eventTypeTitle: services.get(m.eventTypeId)?.title ?? '',
        productId: productOf(m),
        minutes: groupLengthOf(m),
        status: m.status,
        paid: paidAmount > 0 || charged.ticketIds.length > 0,
        price,
        paidAmount,
        currency: charged.currency ?? (price === null ? null : orgCurrency),
        funding: m.packageGrantId ? 'grant' : m.paymentPlanId ? 'plan' : 'cash',
        ticketIds: charged.ticketIds,
        referenced: references.get(m.id) ?? [],
      };
    });
    return { groupId, members, ...(retired.length ? { retired } : {}) };
  }).catch((e: unknown) => {
    rethrowFinancialReadFailure(e);
    console.error('[scheduling] visit lookup failed (detail stands)', e);
    return null;
  });
}

/** Which of these bookings completed short of a supply and nobody has closed it yet. */
async function stockShortagesFor(ctx: CoreCtx, ids: string[]) {
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({ id: schedBookings.id, metadata: schedBookings.metadata })
      .from(schedBookings)
      .where(and(eq(schedBookings.orgId, ctx.tenantId), inArray(schedBookings.id, ids))),
  );
  return rows.flatMap((r) => {
    const shortage = openShortageOf(r.metadata);
    return shortage ? [{ bookingId: r.id, items: publicShortageItems(shortage.items) }] : [];
  });
}

/**
 * The drawer's ticket facet, for the WHOLE event: starts from the lines that
 * charged ANY of `ids` (one id for a single-service event, every member of the
 * visit otherwise), then enriches each distinct ticket with what the hover card
 * shows and the ticket page links to — ONE query per table, never one per ticket.
 *
 * `lineTotal` is therefore what THIS EVENT cost on that ticket (the sum of its
 * members' lines, which is also just the booking's own line when `ids` is one),
 * and `otherLines` is what ELSE the customer bought — sibling services of the
 * same event are not "also bought", they are this event.
 *
 * `profiles` is the global identity table (outside the org-scoped role), so the
 * cashier name is read on the plain core handle and only for ids this org's own
 * tickets already named — same rule as the status-log actors below.
 */
async function ticketRefsForBookings(ctx: CoreCtx, ids: string[]): Promise<BookingTicketRef[]> {
  if (ids.length === 0) return [];
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({
        ticketId: posTickets.id,
        humanId: posTickets.humanId,
        submittedAt: posTickets.submittedAt,
        status: posTickets.status,
        currency: posTickets.currency,
        lineTotal: posTicketLines.total,
        subtotal: posTickets.subtotal,
        discount: posTickets.discount,
        total: posTickets.total,
        note: posTickets.note,
        createdBy: posTickets.createdBy,
        invoiceProviderRef: posTickets.invoiceProviderRef,
      })
      .from(posTicketLines)
      .innerJoin(posTickets, eq(posTickets.id, posTicketLines.ticketId))
      .where(
        and(
          eq(posTicketLines.orgId, ctx.tenantId),
          eq(posTickets.orgId, ctx.tenantId),
          inArray(posTicketLines.bookingId, ids),
        ),
      )
      .orderBy(desc(posTickets.submittedAt)),
  );
  if (rows.length === 0) return [];
  // One row per EVENT line; the ticket is the unit the drawer renders, so the
  // event's lines on the same ticket collapse into one ref with their sum.
  const perTicket = new Map<string, { row: (typeof rows)[number]; lineMinor: bigint }>();
  for (const row of rows) {
    checkedTicket(row);
    const lineMinor = storedMoneyMinor(row.lineTotal);
    storedMinorNumber(lineMinor);
    const seen = perTicket.get(row.ticketId);
    if (seen) seen.lineMinor += lineMinor;
    else perTicket.set(row.ticketId, { row, lineMinor });
  }
  const ticketIds = [...perTicket.keys()];
  const providerRefs = [
    ...new Set(rows.map((r) => r.invoiceProviderRef).filter(Boolean)),
  ] as string[];

  const [payments, allLines, emissions, invoices] = await withOrgCore(ctx, (tx) =>
    Promise.all([
      tx
        .select({
          ticketId: posPayments.ticketId,
          method: posPayments.method,
          amount: posPayments.amount,
          tendered: posPayments.tendered,
        })
        .from(posPayments)
        .where(
          and(
            eq(posPayments.orgId, ctx.tenantId),
            inArray(posPayments.ticketId, ticketIds),
            paymentArrived,
          ),
        )
        .orderBy(asc(posPayments.paidAt)),
      tx
        .select({
          ticketId: posTicketLines.ticketId,
          bookingId: posTicketLines.bookingId,
          description: posTicketLines.description,
        })
        .from(posTicketLines)
        .where(
          and(eq(posTicketLines.orgId, ctx.tenantId), inArray(posTicketLines.ticketId, ticketIds)),
        )
        .orderBy(asc(posTicketLines.lineNo)),
      tx
        .select({
          ticketId: posEmissions.ticketId,
          docType: posEmissions.docType,
          serie: posEmissions.serie,
          correlativo: posEmissions.correlativo,
          status: posEmissions.status,
        })
        .from(posEmissions)
        .where(and(eq(posEmissions.orgId, ctx.tenantId), inArray(posEmissions.ticketId, ticketIds)))
        .orderBy(desc(posEmissions.createdAt)),
      providerRefs.length
        ? tx
            .select({ id: finInvoices.id, providerRef: finInvoices.providerRef })
            .from(finInvoices)
            .where(
              and(
                eq(finInvoices.orgId, ctx.tenantId),
                inArray(finInvoices.providerRef, providerRefs),
              ),
            )
        : Promise.resolve([] as { id: string; providerRef: string }[]),
    ]),
  );

  payments.forEach(checkedPayment);
  const cashierIds = [...new Set(rows.map((r) => r.createdBy).filter(Boolean))] as string[];
  const cashierNames = cashierIds.length
    ? await ctx.db
        .select({ id: profiles.id, displayName: profiles.displayName, email: profiles.email })
        .from(profiles)
        .where(inArray(profiles.id, cashierIds))
        .then((found) => new Map(found.map((r) => [r.id, r.displayName || r.email || null])))
        .catch((e: unknown) => {
          console.error('[scheduling] cashier lookup failed (detail stands)', e);
          return new Map<string, string | null>();
        })
    : new Map<string, string | null>();

  const group = <T extends { ticketId: string }>(list: T[]) => {
    const out = new Map<string, T[]>();
    for (const row of list) {
      const bucket = out.get(row.ticketId);
      if (bucket) bucket.push(row);
      else out.set(row.ticketId, [row]);
    }
    return out;
  };
  const paymentsByTicket = group(payments);
  const linesByTicket = group(allLines);
  const emissionsByTicket = group(emissions);
  const invoiceByRef = new Map(invoices.map((i) => [i.providerRef, i.id]));

  const own = new Set(ids);
  return [...perTicket.values()].map(({ row: r, lineMinor }) => {
    const lines = linesByTicket.get(r.ticketId) ?? [];
    const docs = emissionsByTicket.get(r.ticketId) ?? [];
    return {
      ticketId: r.ticketId,
      humanId: r.humanId,
      submittedAt: r.submittedAt,
      status: r.status,
      currency: r.currency,
      lineTotal: minorToDecimal(lineMinor),
      subtotal: r.subtotal,
      discount: r.discount,
      total: r.total,
      note: r.note,
      payments: (paymentsByTicket.get(r.ticketId) ?? []).map((p) => ({
        method: p.method,
        amount: p.amount,
      })),
      otherLines: lines
        .filter((l) => !(l.bookingId && own.has(l.bookingId)))
        .map((l) => l.description),
      lineCount: lines.length,
      // An accepted document is the truth even when a later attempt exists;
      // rows stuck 'pending' are the shadow-emission loss measure, not the doc.
      emission: docs.find((d) => d.status === 'accepted') ?? docs[0] ?? null,
      createdByName: r.createdBy ? (cashierNames.get(r.createdBy) ?? null) : null,
      invoiceId: r.invoiceProviderRef ? (invoiceByRef.get(r.invoiceProviderRef) ?? null) : null,
    };
  });
}

/** Optional module absence may degrade; corrupt financial facts must remain visible. */
function rethrowFinancialReadFailure(error: unknown): void {
  if (
    error instanceof PosError &&
    ['invalid_stored_amount', 'unsupported_pos_currency'].includes(error.code)
  ) {
    reportStoredMoneyFailure(error);
    throw error;
  }
}

/**
 * The detail payload. `getBooking` stays the cheap single-row read the complete
 * / accrual routes use; this is the drawer's read, and it deliberately fails
 * SOFT on the POS and stock facets — an org with those modules off (or tables
 * absent) must still get the appointment, not a 500.
 */
export async function getBookingDetail(
  ctx: CoreCtx,
  id: string,
  opts: { maskAttendeePii?: boolean } = {},
): Promise<BookingDetail | null> {
  const base = await withOrgCore(ctx, async (tx) => {
    const [booking] = await tx
      .select()
      .from(schedBookings)
      .where(and(eq(schedBookings.id, id), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1);
    if (!booking || booking.status === RETIRED_SERVICE_STATUS) return null;
    const [eventType] = await tx
      .select()
      .from(schedEventTypes)
      .where(
        and(eq(schedEventTypes.id, booking.eventTypeId), eq(schedEventTypes.orgId, ctx.tenantId)),
      )
      .limit(1);
    const [resource] = await tx
      .select()
      .from(schedResources)
      .where(and(eq(schedResources.id, booking.resourceId), eq(schedResources.orgId, ctx.tenantId)))
      .limit(1);
    const contacts = booking.crmContactId
      ? await tx
          .select({
            id: crmContacts.id,
            displayName: crmContacts.displayName,
            partyId: crmContacts.partyId,
          })
          .from(crmContacts)
          .where(and(eq(crmContacts.id, booking.crmContactId), eq(crmContacts.orgId, ctx.tenantId)))
          .limit(1)
      : [];
    const statusHistory = await tx
      .select()
      .from(schedBookingStatusLog)
      .where(
        and(eq(schedBookingStatusLog.orgId, ctx.tenantId), eq(schedBookingStatusLog.bookingId, id)),
      )
      .orderBy(asc(schedBookingStatusLog.changedAt));
    const occurrences = booking.seriesId
      ? await tx
          .select({
            id: schedBookings.id,
            seriesIndex: schedBookings.seriesIndex,
            startTime: schedBookings.startTime,
            endTime: schedBookings.endTime,
            status: schedBookings.status,
          })
          .from(schedBookings)
          .where(
            and(
              eq(schedBookings.orgId, ctx.tenantId),
              eq(schedBookings.seriesId, booking.seriesId),
            ),
          )
          .orderBy(asc(schedBookings.seriesIndex))
      : [];
    return {
      booking,
      eventType: eventType ?? null,
      resource: resource ?? null,
      contact: contacts[0] ?? null,
      statusHistory,
      occurrences,
    };
  });
  if (!base) return null;

  const booking = opts.maskAttendeePii
    ? {
        ...base.booking,
        attendeeEmail: base.booking.attendeeEmail
          ? maskPii(base.booking.attendeeEmail)
          : base.booking.attendeeEmail,
        attendeePhone: base.booking.attendeePhone
          ? maskPii(base.booking.attendeePhone)
          : base.booking.attendeePhone,
      }
    : base.booking;

  const grant = base.booking.packageGrantId
    ? await getGrant(ctx, base.booking.packageGrantId).catch((e: unknown) => {
        rethrowFinancialReadFailure(e);
        console.error('[scheduling] grant lookup failed (detail stands)', e);
        return null;
      })
    : null;
  const plan = base.booking.paymentPlanId
    ? await getPlan(ctx, base.booking.paymentPlanId).catch((e: unknown) => {
        rethrowFinancialReadFailure(e);
        console.error('[scheduling] plan lookup failed (detail stands)', e);
        return null;
      })
    : null;
  const accruals = await accrualSummaryForSources(ctx, 'booking', [id]).catch((e: unknown) => {
    console.error('[scheduling] accrual summary failed (detail stands)', e);
    return [] as AccrualSourceSummary[];
  });
  // The visit resolves FIRST: its member ids are the scope of the ticket facet,
  // which describes the whole event rather than the clicked service.
  const visit = await visitForBooking(ctx, base.booking);
  const eventIds = visit?.members.length ? visit.members.map((m) => m.id) : [id];
  const tickets = await ticketRefsForBookings(ctx, eventIds).catch((e: unknown) => {
    rethrowFinancialReadFailure(e);
    console.error('[scheduling] ticket lookup failed (detail stands)', e);
    return [] as BookingTicketRef[];
  });
  const stockShortages = await stockShortagesFor(ctx, eventIds);
  // The anchor (`visit`'s lead, or `id` itself when there is no visit) owns
  // the event's product lines, independent of which member was fetched.
  const anchorId = visit?.members[0]?.id ?? id;
  const products = await visitProductsForAnchor(ctx, anchorId, eventIds);
  // One PK lookup, ungrouped only: a visit's members already carry their price.
  const priceProductId = visit ? null : (booking.productId ?? base.eventType?.productId ?? null);
  const unitPrice = priceProductId
    ? await withOrgCore(ctx, async (tx) => {
        const [r] = await tx
          .select({ unitPrice: finProducts.unitPrice })
          .from(finProducts)
          .where(
            and(
              eq(finProducts.orgId, ctx.tenantId),
              eq(finProducts.id, priceProductId),
              eq(finProducts.active, true),
            ),
          )
          .limit(1);
        return r ? catalogPrice(r.unitPrice) : null;
      })
    : null;

  // Who moved the status. `profiles` is the global identity table — outside the
  // org-scoped `withOrgCore` role, so it is read on the plain core handle, and
  // only for ids this org's own log already named. Fail-soft like every other
  // facet: an unresolved name must not cost the operator the appointment.
  const actorIds = [...new Set(base.statusHistory.map((h) => h.changedBy).filter(Boolean))];
  const actorNames = actorIds.length
    ? await ctx.db
        .select({ id: profiles.id, displayName: profiles.displayName, email: profiles.email })
        .from(profiles)
        .where(inArray(profiles.id, actorIds as string[]))
        .then((rows) => new Map(rows.map((r) => [r.id, r.displayName || r.email || null])))
        .catch((e: unknown) => {
          console.error('[scheduling] actor lookup failed (detail stands)', e);
          return new Map<string, string | null>();
        })
    : new Map<string, string | null>();

  // Fail-soft like every other facet: a follow-up read must not cost the operator the appointment.
  const reconfirm = await getCaseForBooking(ctx, eventIds, {
    maskPii: opts.maskAttendeePii === true,
  }).catch((e: unknown) => {
    console.error(
      '[scheduling] follow-up lookup failed (detail stands)',
      e instanceof Error ? e.name : 'unknown',
    );
    return null;
  });

  const noTags = new Map<string, CalTag[]>();
  const [ownTags, eventTypeTags, productTags, contactTags] = await Promise.all([
    getTagLinks(ctx, 'booking', [id]),
    getTagLinks(ctx, 'event_type', [booking.eventTypeId]),
    booking.productId ? getTagLinks(ctx, 'product', [booking.productId]) : noTags,
    booking.crmContactId ? getContactTagsBulk(ctx, [booking.crmContactId]) : noTags,
  ]).catch((e: unknown) => {
    console.error('[scheduling] tag lookup failed (detail stands)', e);
    return [noTags, noTags, noTags, noTags] as const;
  });

  return {
    booking,
    eventType: base.eventType,
    resource: base.resource,
    contact: base.contact,
    tags: {
      own: ownTags.get(id) ?? [],
      contact: booking.crmContactId ? (contactTags.get(booking.crmContactId) ?? []) : [],
      service: mergeTags(
        eventTypeTags.get(booking.eventTypeId) ?? [],
        booking.productId ? (productTags.get(booking.productId) ?? []) : [],
      ),
    },
    statusHistory: base.statusHistory.map((h) => ({
      ...h,
      changedByName: h.changedBy ? (actorNames.get(h.changedBy) ?? null) : null,
    })),
    grant,
    plan,
    series: base.booking.seriesId
      ? {
          seriesId: base.booking.seriesId,
          index: base.booking.seriesIndex,
          total: base.occurrences.length,
          occurrences: base.occurrences,
        }
      : null,
    accrual: accruals[0] ?? null,
    stockShortages,
    tickets,
    visit,
    products,
    unitPrice,
    reconfirm,
  };
}
