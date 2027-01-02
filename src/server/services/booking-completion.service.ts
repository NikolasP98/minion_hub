/**
 * Completing an appointment against the exact facts the person confirmed.
 *
 * `previewCompletion` reads, in ONE read-only snapshot, the booking, its open
 * accruals, its service's default consumption, any stock draft and sale mark,
 * and returns those rows together with an opaque `completionRevision` hashed
 * from the same facts. `completeBooking` takes the stock gates and the
 * booking row lock, recomputes the revision from the locked state and refuses
 * a missing or different one (`CompletionStaleError`) before ANY write. Status,
 * status log, draft, issue and release then share that one transaction, so an
 * unexpected failure rolls every effect back. An old dialog, old tab or old
 * agent cannot complete on facts it never saw; it must preview again.
 *
 * The revision is a SHA-256 equality check under the caller's existing
 * authorization and RLS — not a credential.
 */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { pendingBookingStockBasisInTx, settleStockWorkInTx } from './stock-work-intents.service';
import {
  bookingDayCutoff,
  CLOCK_SOURCE_STATUSES,
  isLiveBookingStatus,
  TO_CLOSE,
} from '$lib/components/scheduling/booking-lifecycle';
import { schedulingTimeZone } from '$lib/components/scheduling/calendar-window';
import type { CoreCtx } from '$server/auth/core-ctx';
import { currentAmbientOrgTx } from '$server/db/ambient-org-tx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { posPackageRedemptions } from '$server/db/pg-pos-schema';
import {
  schedBookingStatusLog,
  schedBookings,
  schedResources,
} from '$server/db/pg-scheduling-schema';
import {
  stkAccruals,
  stkConsumption,
  stkEntries,
  stkItems,
  stkLedger,
} from '$server/db/pg-schema/stock';
import { withOrgCore, withOrgCoreTransaction, type CoreTx } from '$server/db/with-org-core';
import { recordAuditInTx } from './activity.service';
import { proposeSoldUnitsInTx, type PlannedUse } from './booking-sold-units';
import { chargingSaleInTx, liveSaleMarkInTx } from './pos/sale-appointments';
import {
  BookingTransitionError,
  patchBookingInTx,
  setBookingStatusInTx,
  type BookingPatch,
} from './scheduling-bookings.service';
import {
  bookingStockCheckpointsInTx,
  defaultWarehouseInTx,
  planBookingAccrualSnapshotInTx,
  realizeAccrualsInTx,
  releaseAccrualsInTx,
  replaceOpenBookingReservationInTx,
  type RealizeResult,
} from './stock-accruals.service';
import { checkpointsForEntry, stockCheckpointsEnabled } from './stock-checkpoints';
import {
  clearBookingShortageInTx,
  clearIssueCancelledInTx,
  plainQty,
  readBookingStockMarksInTx,
  untakenItems,
} from './stock-shortage';
import {
  cancelEntryInTx,
  findEntryBySourceInTx,
  lockStockWrite,
  StockError,
  type Actor,
  type StockWriteGuard,
} from './stock.service';

/** Bump when the canonical fact list below changes: older revisions then refuse. */
const REVISION_VERSION = 'c1';

export class CompletionStaleError extends Error {
  readonly code = 'completion_stale';
  constructor(message = 'appointment changed since it was shown: reload and confirm again') {
    super(message);
    this.name = 'CompletionStaleError';
  }
}

/** Spec 033 S4: a `completed` write for a booking with stock to confirm must
 *  go through `/complete` (the consumption dialog), never a bare status. */
export class ConsumptionConfirmationRequiredError extends Error {
  constructor(readonly bookingIds: string[]) {
    super('consumption must be confirmed before completing: use /complete');
  }
}

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** Database precision (microseconds, UTC), never JS milliseconds. */
const ts = (col: SQL | typeof schedBookings.updatedAt) =>
  sql<string>`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const itemDisplay = {
  itemName: stkItems.name,
  itemUom: stkItems.uom,
  consumptionUom: stkItems.consumptionUom,
  unitsPerStockUom: stkItems.unitsPerStockUom,
  subunitsPerStockUom: stkItems.subunitsPerStockUom,
  diagramEnabled: stkItems.diagramEnabled,
};

/**
 * Everything a completion's effect depends on, read from one transaction. `planned`:
 * what the services completed before this one in the same visit will take.
 */
async function completionFactsInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  bookingId: string,
  lock: boolean,
  planned: readonly PlannedUse[] = [],
) {
  const orgId = ctx.tenantId;
  if (!UUID.test(bookingId)) return null; // a malformed id must not poison the transaction
  const bookingQuery = tx
    .select({
      id: schedBookings.id,
      status: schedBookings.status,
      title: schedBookings.title,
      eventTypeId: schedBookings.eventTypeId,
      productId: schedBookings.productId,
      resourceId: schedBookings.resourceId,
      partyId: schedBookings.partyId,
      startTime: ts(sql`${schedBookings.startTime}`),
      updatedAt: ts(schedBookings.updatedAt),
    })
    .from(schedBookings)
    .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, bookingId)))
    .limit(1);
  const [booking] = await (lock ? bookingQuery.for('update') : bookingQuery);
  if (!booking) return null;
  let open = await tx
    .select({
      id: stkAccruals.id,
      itemId: stkAccruals.itemId,
      warehouseId: stkAccruals.warehouseId,
      finProductId: stkAccruals.finProductId,
      qty: stkAccruals.qty,
      qtyConsumption: stkAccruals.qtyConsumption,
      updatedAt: ts(sql`${stkAccruals.updatedAt}`),
      ...itemDisplay,
    })
    .from(stkAccruals)
    .innerJoin(stkItems, eq(stkItems.id, stkAccruals.itemId))
    .where(
      and(
        eq(stkAccruals.orgId, orgId),
        eq(stkAccruals.source, 'booking'),
        eq(stkAccruals.sourceId, booking.id),
        eq(stkAccruals.status, 'open'),
      ),
    )
    .orderBy(asc(stkAccruals.id));
  const defaults = booking.productId
    ? await tx
        .select({
          id: stkConsumption.id,
          itemId: stkConsumption.itemId,
          qtyPerUnit: stkConsumption.qtyPerUnit,
          updatedAt: ts(sql`${stkConsumption.updatedAt}`),
          ...itemDisplay,
        })
        .from(stkConsumption)
        .innerJoin(stkItems, eq(stkItems.id, stkConsumption.itemId))
        .where(
          and(eq(stkConsumption.orgId, orgId), eq(stkConsumption.finProductId, booking.productId)),
        )
        .orderBy(asc(stkConsumption.itemId))
    : [];
  const entry = await findEntryBySourceInTx(tx, ctx, 'booking', booking.id);
  let pendingBasis = false;
  if (!open.length && !entry && isLiveBookingStatus(booking.status)) {
    const [previous] = await tx
      .select({ id: stkAccruals.id })
      .from(stkAccruals)
      .where(
        and(
          eq(stkAccruals.orgId, orgId),
          eq(stkAccruals.source, 'booking'),
          eq(stkAccruals.sourceId, booking.id),
        ),
      )
      .limit(1);
    const basis = !previous ? await pendingBookingStockBasisInTx(tx, ctx, booking) : null;
    if (basis?.rows.length) {
      const display = await tx
        .select({ id: stkItems.id, ...itemDisplay })
        .from(stkItems)
        .where(
          and(
            eq(stkItems.orgId, orgId),
            inArray(
              stkItems.id,
              basis.rows.map((row) => row.itemId),
            ),
          ),
        );
      const items = new Map(display.map((item) => [item.id, item]));
      if (basis.rows.every((row) => items.has(row.itemId))) {
        open = basis.rows.map((row, index) => ({
          ...items.get(row.itemId)!,
          ...row,
          id: `pending:${basis.revision}:${index}`,
          updatedAt: basis.updatedAt,
        }));
        pendingBasis = true;
      }
    }
  }
  const saleMark = await liveSaleMarkInTx(tx, orgId, booking.id);
  const marks = await readBookingStockMarksInTx(tx, orgId, booking.id);
  const warehouseId = open[0]?.warehouseId ?? (await defaultWarehouseInTx(tx, orgId));
  const checkpoints =
    !saleMark && stockCheckpointsEnabled(orgId)
      ? await bookingStockCheckpointsInTx(tx, orgId, booking.id, open)
      : null;
  // Rewrites the row quantities, so the revision below binds the proposal to the live sale.
  const sold = saleMark
    ? null
    : await proposeSoldUnitsInTx(tx, ctx, booking, warehouseId, open, defaults, planned);
  const canonical = JSON.stringify([
    REVISION_VERSION,
    orgId,
    [
      booking.id,
      booking.status,
      booking.updatedAt,
      booking.eventTypeId,
      booking.productId,
      booking.resourceId,
      booking.partyId,
      booking.startTime,
    ],
    open.map((a) => [
      a.id,
      a.itemId,
      a.warehouseId,
      a.finProductId,
      a.qty,
      a.qtyConsumption,
      a.updatedAt,
    ]),
    defaults.map((d) => [d.id, d.itemId, d.qtyPerUnit, d.updatedAt]),
    entry ? [entry.id, entry.status, entry.updatedAt?.toISOString() ?? null] : null,
    saleMark?.lineId ?? null,
    warehouseId,
    checkpoints
      ? Object.entries(checkpoints)
          .map(([itemId, c]) => [itemId, c.countId])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      : null,
  ]);
  const revision = `${REVISION_VERSION}.${createHash('sha256').update(canonical).digest('hex')}`;
  return {
    booking,
    open,
    defaults,
    saleMark,
    warehouseId,
    checkpoints,
    revision,
    pendingBasis,
    sold,
    entry,
    /** Completed short or its entry cancelled: `realizeAccrualsInTx` issues nothing more. */
    stockSettled: Boolean(marks.shortage || marks.cancelled),
  };
}

/**
 * What a service will issue as proposed; none when its movement exists, left with the sale, was
 * cancelled, or nothing was left for it (its shortage already counts as used).
 * Recipe rows without a reservation are issued only when the person sees and sends rows.
 */
function plannedUse(f: CompletionFacts, withRows: boolean): PlannedUse[] {
  if (f.entry || f.saleMark || f.stockSettled) return [];
  const reserved = new Set(f.open.map((a) => a.itemId));
  return [
    ...f.open.map((a) => ({ itemId: a.itemId, qty: Number(a.qtyConsumption) })),
    ...f.defaults
      .filter((d) => withRows && !reserved.has(d.itemId))
      .map((d) => ({ itemId: d.itemId, qty: Number(d.qtyPerUnit) })),
  ].map((row) => ({ bookingId: f.booking.id, ...row }));
}

/** One owned REPEATABLE READ READ ONLY transaction (same pattern as `withMovementSnapshot`). */
async function withCompletionSnapshot<T>(ctx: CoreCtx, fn: (tx: CoreTx) => Promise<T>) {
  const ambient = currentAmbientOrgTx();
  // A shared GET transaction may already have read in another snapshot.
  if (ambient && !ambient.closed) throw new Error('completion snapshot needs its own transaction');
  return getOrgTransactionDb(ctx.db).transaction(
    (tx) =>
      withOrgCoreTransaction(ctx, tx, async (t) => {
        const [mode] = await t.execute<{ iso: string; ro: string }>(
          sql`select current_setting('transaction_isolation') as iso, current_setting('transaction_read_only') as ro`,
        );
        if (mode?.iso !== 'repeatable read' || mode?.ro !== 'on')
          throw new Error('completion snapshot is not repeatable read');
        return fn(t);
      }),
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

const num = (v: unknown) => (v == null ? null : Number(v));
const displayRow = (r: {
  itemId: string;
  itemName: string;
  itemUom: string;
  consumptionUom: string | null;
  unitsPerStockUom: unknown;
  subunitsPerStockUom: unknown;
  diagramEnabled: boolean;
}) => ({
  itemId: r.itemId,
  itemName: r.itemName,
  uom: r.itemUom,
  consumptionUom: r.consumptionUom,
  unitsPerStockUom: num(r.unitsPerStockUom),
  subunitsPerStockUom: num(r.subunitsPerStockUom),
  diagramEnabled: r.diagramEnabled,
});

export type CompletionPreview = NonNullable<Awaited<ReturnType<typeof previewCompletion>>>;

/**
 * The rows the completion dialog shows and the revision that binds them, from
 * one snapshot. `stockRows: false` (stock module off or no stock access) keeps
 * today's visibility: no rows, the revision still binds the hidden facts.
 * `after`: the services of the visit that `completeBookings` completes before this
 * one, in that order; one sharing their sale proposes only what they leave.
 */
export function previewCompletion(
  ctx: CoreCtx,
  bookingId: string,
  opts: { stockRows: boolean; after?: readonly string[] },
) {
  return withCompletionSnapshot(ctx, async (tx) => {
    const planned: PlannedUse[] = [];
    for (const id of opts.after ?? []) {
      const earlier = await completionFactsInTx(tx, ctx, id, false, planned);
      if (earlier) planned.push(...plannedUse(earlier, opts.stockRows));
    }
    const f = await completionFactsInTx(tx, ctx, bookingId, false, planned);
    if (!f) return null;
    const show = opts.stockRows;
    return {
      bookingId: f.booking.id,
      status: f.booking.status,
      title: f.booking.title,
      productId: f.booking.productId,
      completionRevision: f.revision,
      /** Where the supplies leave from, so a screen can show what is left there. */
      warehouseId: show ? f.warehouseId : null,
      issuedAtSale: show && f.saleMark ? { humanId: f.saleMark.humanId } : null,
      accruals:
        show && !f.saleMark
          ? f.open.map((a) => ({
              ...displayRow(a),
              qty: Number(a.qty),
              qtyConsumption: Number(a.qtyConsumption),
            }))
          : [],
      defaults:
        show && !f.saleMark
          ? f.defaults.map((d) => ({ ...displayRow(d), qtyPerUnit: Number(d.qtyPerUnit) }))
          : [],
      /** Set when the sale changed the proposed quantities: units sold, and what was already used. */
      sold: show ? f.sold : null,
      ...(show && f.checkpoints ? { checkpoints: f.checkpoints } : {}),
      /** Stock is visible and this service has nothing to deduct: no reservation and no recipe. */
      noRecipe: show && !f.saleMark && !f.open.length && !f.defaults.length,
    };
  });
}

export interface CompleteBookingInput {
  bookingId: string;
  /** The `completionRevision` of the preview the person confirmed. */
  completionRevision: string | null | undefined;
  lines?: { itemId: string; qty: number; qtyConsumption?: number | null }[] | null;
  warehouseId?: string | null;
  expectedCheckpointItems?: readonly string[];
  actor: Actor;
}

/** A service was refused, so nothing was completed or saved. `cause` says why. */
export class VisitRefusedError extends Error {
  constructor(
    readonly bookingId: string,
    override readonly cause: CompletionStaleError | BookingTransitionError | StockError,
  ) {
    super(cause.message);
    this.name = 'VisitRefusedError';
  }
}

/**
 * The one completion command (scheduling, POS and gateway). Refuses a stale or
 * missing revision, rows outside the previewed items, or a warehouse other than
 * the previewed one, before any write. Returns null when the booking is not in
 * this org. A `BookingTransitionError` (closed booking) rolls back too.
 */
export async function completeBooking(
  ctx: CoreCtx,
  input: CompleteBookingInput,
): Promise<RealizeResult | null> {
  const [result] = await completeBookings(ctx, [input]);
  return result ?? null;
}

/**
 * `completeBooking` for a visit's services, in one transaction: every service is
 * locked and checked before the first write, then all complete or none does
 * (`VisitRefusedError` names the one that refused). Each issue reads the bins the
 * previous one left, so services sharing an item are counted together. A short
 * service completes, alone or in a visit: what is left leaves and `stockWarning` names
 * the rest (owner, 2026-12-24 and 27). Any other stock error refuses them all, one service
 * or many, a retried older draft included.
 */
export function completeBookings(
  ctx: CoreCtx,
  inputs: readonly CompleteBookingInput[],
): Promise<(RealizeResult | null)[]> {
  const visit = inputs.length > 1;
  const step = async <T>(input: CompleteBookingInput, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      if (
        e instanceof StockError ||
        (visit && (e instanceof CompletionStaleError || e instanceof BookingTransitionError))
      )
        throw new VisitRefusedError(input.bookingId, e);
      throw e;
    }
  };
  return withOrgCore(ctx, async (tx) => {
    const guard = await lockStockWrite(tx, ctx);
    const facts = new Map<CompleteBookingInput, CompletionFacts | null>();
    // Booking rows in ascending id order, like a sale (`assertLineBookingsInTx`).
    if (visit)
      await tx
        .select({ id: schedBookings.id })
        .from(schedBookings)
        .where(
          and(
            eq(schedBookings.orgId, ctx.tenantId),
            inArray(
              schedBookings.id,
              inputs.map((i) => i.bookingId).filter((id) => UUID.test(id)),
            ),
          ),
        )
        .orderBy(asc(schedBookings.id))
        .for('update');
    // Then in the order the visit was shown: services sharing a sale split its quantity that way.
    const planned: PlannedUse[] = [];
    for (const input of inputs) {
      const f = await step(input, () => confirmedFactsInTx(tx, ctx, input, visit, planned));
      facts.set(input, f);
      if (f) planned.push(...plannedUse(f, input.lines != null));
    }
    const results: (RealizeResult | null)[] = [];
    for (const input of inputs) {
      const f = facts.get(input);
      results.push(
        f ? await step(input, () => completeConfirmedInTx(tx, ctx, guard, f, input)) : null,
      );
    }
    return results;
  });
}

type CompletionFacts = NonNullable<Awaited<ReturnType<typeof completionFactsInTx>>>;

/** Locks the booking and checks the confirmation against its current facts; writes nothing. */
async function confirmedFactsInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: CompleteBookingInput,
  visit: boolean,
  planned: readonly PlannedUse[],
): Promise<CompletionFacts | null> {
  const f = await completionFactsInTx(tx, ctx, input.bookingId, true, planned);
  if (!f) {
    if (visit) throw new CompletionStaleError();
    return null;
  }
  if (!input.completionRevision || input.completionRevision !== f.revision)
    throw new CompletionStaleError();
  const allowed = new Set([...f.open, ...f.defaults].map((r) => r.itemId));
  if (input.lines?.some((l) => !allowed.has(l.itemId)))
    throw new CompletionStaleError('a confirmed row is not part of this appointment: reload');
  if (input.warehouseId && input.warehouseId !== f.warehouseId)
    throw new CompletionStaleError('the warehouse changed: reload and confirm again');
  return f;
}

/** A flagged shortage leaves no stock work behind: nothing moves later. A refused draft does. */
function stockWorkAfter({ stockWarning }: RealizeResult): ['blocked' | 'settled', string | null] {
  return stockWarning && (stockWarning.draft || !stockWarning.items)
    ? ['blocked', stockWarning.code]
    : ['settled', null];
}

async function completeConfirmedInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  f: CompletionFacts,
  input: CompleteBookingInput,
): Promise<RealizeResult> {
  const { booking } = f;
  if (booking.status !== 'completed')
    await setBookingStatusInTx(tx, ctx, booking.id, 'completed', { actor: input.actor });
  const result = await realizeAccrualsInTx(tx, ctx, guard, {
    source: 'booking',
    sourceId: booking.id,
    lines:
      input.lines ??
      // "As proposed" (an agent, or a caller who cannot see stock): the rows the preview shows.
      (f.pendingBasis || (f.sold && f.open.length)
        ? f.open
            .map((row) => ({
              itemId: row.itemId,
              qty: Number(row.qty),
              qtyConsumption: Number(row.qtyConsumption),
            }))
            .filter((l) => !f.sold || l.qty > 0)
        : null),
    ...(input.expectedCheckpointItems
      ? { expectedCheckpointItems: input.expectedCheckpointItems }
      : {}),
    warehouseId: f.warehouseId,
    finProductId: booking.productId,
    partyId: booking.partyId,
    note: `Booking: ${booking.title}`,
    actor: input.actor,
    refuse: true,
  });
  await settleStockWorkInTx(
    tx,
    ctx,
    'booking',
    booking.id,
    ...stockWorkAfter(result),
    'booking_accrue',
  );
  return result;
}

/**
 * A bare `{status: 'completed'}` PATCH (one-click complete, a visit-wide status,
 * the general editor), under the same gates as `completeBooking`. Refuses with
 * `ConsumptionConfirmationRequiredError` when the booking was not yet completed
 * and, after the patch, holds an open accrual or a mapped service (any qty):
 * those must be confirmed through the preview. Otherwise the patch, status log
 * and a resume of an existing stock draft share one transaction.
 */
export function completeBookingByStatus(
  ctx: CoreCtx,
  input: { bookingId: string; patch: StatusPatch; actor: Actor },
) {
  return withOrgCore(ctx, async (tx) =>
    completeByStatusInTx(tx, ctx, await lockStockWrite(tx, ctx), input),
  );
}

/** One service refused a visit-wide status, so none of the visit was completed. */
export class VisitStatusRefusedError extends Error {
  constructor(
    readonly bookingId: string,
    override readonly cause: unknown,
  ) {
    super('visit status refused');
    this.name = 'VisitStatusRefusedError';
  }
}

/** `completeBookingByStatus` for the services of a visit, in one transaction: all or none. */
export function completeBookingsByStatus(
  ctx: CoreCtx,
  input: { bookingIds: readonly string[]; patch: StatusPatch; actor: Actor },
) {
  return withOrgCore(ctx, async (tx) => {
    const guard = await lockStockWrite(tx, ctx);
    // Booking rows in ascending id order, as in `completeBookings`.
    for (const id of [...input.bookingIds].sort()) await completionFactsInTx(tx, ctx, id, true);
    const results: Awaited<ReturnType<typeof completeByStatusInTx>>[] = [];
    for (const bookingId of input.bookingIds)
      try {
        results.push(await completeByStatusInTx(tx, ctx, guard, { ...input, bookingId }));
      } catch (e) {
        throw new VisitStatusRefusedError(bookingId, e);
      }
    return results;
  });
}

type StatusPatch = BookingPatch & { status: 'completed' };

async function completeByStatusInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  input: { bookingId: string; patch: StatusPatch; actor: Actor },
) {
  const before = await completionFactsInTx(tx, ctx, input.bookingId, true);
  if (!before) throw new Error('booking not found');
  const booking = await patchBookingInTx(tx, ctx, before.booking.id, input.patch, guard);
  // Read after the patch: a service changed in the same body counts.
  const after = await completionFactsInTx(tx, ctx, booking.id, false);
  if (before.booking.status !== 'completed' && (after?.open.length || after?.defaults.length))
    throw new ConsumptionConfirmationRequiredError([booking.id]);
  const r = await realizeAccrualsInTx(tx, ctx, guard, {
    source: 'booking',
    sourceId: booking.id,
    resumeOnly: true,
    finProductId: booking.productId,
    partyId: booking.partyId,
    note: `Booking: ${booking.title}`,
    actor: input.actor,
    refuse: true,
  });
  await settleStockWorkInTx(tx, ctx, 'booking', booking.id, ...stockWorkAfter(r), 'booking_accrue');
  return { booking, stockWarning: r.stockWarning };
}

/** Why a completion cannot be undone; the route turns each into a sentence. */
export class UndoCompletionError extends Error {
  constructor(
    readonly code: 'not_completed' | 'issued_at_sale' | 'counted_stock' | 'stock_refused',
    readonly detail: Record<string, string> = {},
  ) {
    super(code);
    this.name = 'UndoCompletionError';
  }
}

/** Where the undone visit went: the paid-service tray, its package, or back on its slot. */
export type UndoCompletionOutcome = 'tray' | 'package' | 'slot';
/** What happened to the recorded stock: returned to the bins, kept by a later count, or none
 *  had been issued (no recipe, nothing confirmed, or the completion only left a draft). */
export type UndoCompletionStock = 'returned' | 'counted' | 'partly_counted' | 'none';

/**
 * "Deshacer completado" (FACES 2026-12-17: a visit completed by mistake). One
 * transaction under the stock gates and the booking lock:
 * - the booking's own stock issue is reversed with `cancelEntryInTx` (reversing
 *   ledger rows, the entry kept as `cancelled`, an audit row on the entry), a
 *   draft is cancelled, a flagged shortage is cleared. On a checkpoint org, a count locked AFTER the issue
 *   keeps its quantities: the reversal is recorded as absorbed (`stock: 'counted'`);
 * - the status goes back to what it was before the completion (the latest
 *   `→ completed` log row, `pending` when unknown or no longer live; `to_close`
 *   only while the visit's day has passed) with a `completion_undone` log row,
 *   so a confirmed appointment stays confirmed;
 * - a booking a live sale charges, or that drew a package session, is then
 *   cancelled through `setBookingStatusInTx`, which hands the paid line back to
 *   the tray and the session back to the package (the `unscheduleVisit` rule),
 *   and every reservation still open on it is released;
 * - otherwise it stays on its slot and the reservations the completion issued
 *   reopen, so the next completion asks for those supplies again.
 * Refuses, before any write, when the supplies left with a sale (only that
 * sale's correction can return them) or a stock count had already absorbed the
 * original issue. Returns null when the booking is not in this org.
 */
/** The latest `from_status` of a log move into `toStatus`, or null. */
async function statusBeforeInTx(tx: CoreTx, orgId: string, bookingId: string, toStatus: string) {
  const [row] = await tx
    .select({ status: schedBookingStatusLog.fromStatus })
    .from(schedBookingStatusLog)
    .where(
      and(
        eq(schedBookingStatusLog.orgId, orgId),
        eq(schedBookingStatusLog.bookingId, bookingId),
        eq(schedBookingStatusLog.toStatus, toStatus),
      ),
    )
    .orderBy(desc(schedBookingStatusLog.changedAt), desc(schedBookingStatusLog.id))
    .limit(1);
  return row?.status ?? null;
}

/**
 * The live status to restore: the one the visit had before it was completed. `to_close` only
 * holds for a visit whose day has passed (the midnight clock's rule); a visit moved to today or
 * later gets the status it had before the clock closed it, so reminders see it again.
 */
async function statusBeforeCompletionInTx(
  tx: CoreTx,
  orgId: string,
  booking: { id: string; startTime: Date },
): Promise<string> {
  const before = await statusBeforeInTx(tx, orgId, booking.id, 'completed');
  if (!before || !isLiveBookingStatus(before)) return 'pending';
  if (before !== TO_CLOSE) return before;
  const resources = await tx
    .select({ active: schedResources.active, timezone: schedResources.timezone })
    .from(schedResources)
    .where(eq(schedResources.orgId, orgId))
    .orderBy(asc(schedResources.name));
  const cutoff = bookingDayCutoff(new Date(), schedulingTimeZone(resources));
  if (cutoff && booking.startTime < cutoff) return TO_CLOSE;
  const open = await statusBeforeInTx(tx, orgId, booking.id, TO_CLOSE);
  return open && (CLOCK_SOURCE_STATUSES as readonly string[]).includes(open) ? open : 'pending';
}

export function undoBookingCompletion(
  ctx: CoreCtx,
  input: { bookingId: string; actor: Actor },
): Promise<{
  outcome: UndoCompletionOutcome;
  status: string;
  stock: UndoCompletionStock;
  reversedEntryId: string | null;
} | null> {
  const reason = 'completion_undone';
  return withOrgCore(ctx, async (tx) => {
    const guard = await lockStockWrite(tx, ctx);
    if (!UUID.test(input.bookingId)) return null;
    const orgId = ctx.tenantId;
    const [booking] = await tx
      .select({
        id: schedBookings.id,
        status: schedBookings.status,
        startTime: schedBookings.startTime,
        productId: schedBookings.productId,
      })
      .from(schedBookings)
      .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, input.bookingId)))
      .limit(1)
      .for('update');
    if (!booking) return null;
    if (booking.status !== 'completed') throw new UndoCompletionError('not_completed');
    const sale = await liveSaleMarkInTx(tx, orgId, booking.id);
    if (sale) throw new UndoCompletionError('issued_at_sale', { sale: sale.humanId });

    const entry = await findEntryBySourceInTx(tx, ctx, 'booking', booking.id);
    const { shortage, cancelled } = await readBookingStockMarksInTx(tx, orgId, booking.id);
    let reopenIds: string[] = [];
    let stock: UndoCompletionStock = 'none';
    if (entry?.status === 'submitted') {
      if ((await checkpointsForEntry(tx, orgId, entry.id)).length)
        throw new UndoCompletionError('counted_stock');
      reopenIds = (
        await tx
          .select({ id: stkAccruals.id })
          .from(stkAccruals)
          .where(
            and(
              eq(stkAccruals.orgId, orgId),
              eq(stkAccruals.source, 'booking'),
              eq(stkAccruals.sourceId, booking.id),
              eq(stkAccruals.status, 'realized'),
              eq(stkAccruals.realizedEntryId, entry.id),
            ),
          )
      ).map((r) => r.id);
      const ledgerRows = async () =>
        (
          await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(stkLedger)
            .where(and(eq(stkLedger.orgId, orgId), eq(stkLedger.entryId, entry.id)))
        )[0]?.n ?? 0;
      const postedBefore = await ledgerRows();
      try {
        await cancelEntryInTx(tx, ctx, guard, entry.id, input.actor);
      } catch (e) {
        if (e instanceof StockError)
          throw new UndoCompletionError('stock_refused', { reason: e.message });
        throw e;
      }
      const absorbed = (await checkpointsForEntry(tx, orgId, entry.id)).some(
        (c) => c.phase === 'cancel',
      );
      // Reversal rows join the entry's ledger; a later count absorbs the rest (phase 'cancel').
      const moved = (await ledgerRows()) > postedBefore;
      stock = absorbed ? (moved ? 'partly_counted' : 'counted') : 'returned';
      await recordAuditInTx(tx, ctx, {
        refType: 'stk_entry',
        refId: entry.id,
        op: 'workflow',
        changes: [{ field: 'status', label: 'Cancel', old: 'submitted', new: 'cancelled' }],
        actor: input.actor,
      });
    } else if (entry?.status === 'draft') {
      await tx
        .update(stkEntries)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(and(eq(stkEntries.orgId, orgId), eq(stkEntries.id, entry.id)));
    }

    if (shortage || cancelled) {
      // Released, not realized: an item of which nothing was left, and every item of an entry
      // someone cancelled before this undo. They reopen with the rest.
      const untaken = [...untakenItems(shortage), ...(cancelled?.untaken ?? [])];
      const released = [
        ...(untaken.length ? [inArray(stkAccruals.itemId, untaken)] : []),
        ...(cancelled ? [eq(stkAccruals.realizedEntryId, cancelled.entryId)] : []),
      ];
      if (released.length)
        reopenIds.push(
          ...(
            await tx
              .select({ id: stkAccruals.id })
              .from(stkAccruals)
              .where(
                and(
                  eq(stkAccruals.orgId, orgId),
                  eq(stkAccruals.source, 'booking'),
                  eq(stkAccruals.sourceId, booking.id),
                  eq(stkAccruals.status, 'released'),
                  or(...released),
                ),
              )
          ).map((r) => r.id),
        );
      await clearBookingShortageInTx(tx, orgId, booking.id);
    }
    // Also the mark this undo's own cancellation left.
    await clearIssueCancelledInTx(tx, orgId, booking.id);

    // `setBookingStatusInTx` never reopens a closed booking: this is the one audited way back.
    const status = await statusBeforeCompletionInTx(tx, orgId, booking);
    await tx
      .update(schedBookings)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, booking.id)));
    await tx.insert(schedBookingStatusLog).values({
      orgId,
      bookingId: booking.id,
      fromStatus: 'completed',
      toStatus: status,
      reason,
      changedBy: input.actor.id ?? ctx.profileId ?? null,
    });

    const reversedEntryId = entry?.status === 'submitted' ? entry.id : null;
    const charged = await chargingSaleInTx(tx, orgId, booking.id);
    const [session] = charged
      ? []
      : await tx
          .select({ id: posPackageRedemptions.id })
          .from(posPackageRedemptions)
          .where(
            and(
              eq(posPackageRedemptions.orgId, orgId),
              eq(posPackageRedemptions.bookingId, booking.id),
              isNull(posPackageRedemptions.reversedAt),
            ),
          )
          .limit(1);
    if (charged || session) {
      await setBookingStatusInTx(tx, ctx, booking.id, 'cancelled', {
        reason,
        actor: input.actor,
      });
      // A draft left by the completion never realized its reservations: free them with the booking.
      await releaseAccrualsInTx(tx, ctx, 'booking', booking.id);
      return {
        outcome: charged ? 'tray' : 'package',
        status: 'cancelled',
        stock,
        reversedEntryId,
      };
    }
    if (reopenIds.length)
      await tx
        .update(stkAccruals)
        .set({
          status: 'open',
          releasedAt: null,
          realizedEntryId: null,
          realizedQty: null,
          realizedValue: null,
          realizedAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(stkAccruals.orgId, orgId), inArray(stkAccruals.id, reopenIds)));
    // The reservation left out what a sale had taken. That sale was voided since, so the next
    // completion needs that part too.
    const returned = (shortage?.items ?? []).filter((i) => i.returned);
    if (returned.length) {
      const open = await tx
        .select({ itemId: stkAccruals.itemId, qtyConsumption: stkAccruals.qtyConsumption })
        .from(stkAccruals)
        .where(
          and(
            eq(stkAccruals.orgId, orgId),
            eq(stkAccruals.source, 'booking'),
            eq(stkAccruals.sourceId, booking.id),
            eq(stkAccruals.status, 'open'),
          ),
        );
      const needed = new Map(open.map((a) => [a.itemId, Number(a.qtyConsumption)]));
      for (const i of returned)
        needed.set(i.itemId, plainQty((needed.get(i.itemId) ?? 0) + i.returned!));
      const rows = await planBookingAccrualSnapshotInTx(tx, ctx, {
        source: 'booking',
        sourceId: booking.id,
        finProductId: booking.productId,
        lines: [...needed].map(([itemId, qtyConsumption]) => ({ itemId, qtyConsumption })),
      });
      if (rows.length)
        await replaceOpenBookingReservationInTx(tx, ctx, guard, booking.id, rows, {
          archiveReleasedOverlap: true,
        });
    }
    return { outcome: 'slot', status, stock, reversedEntryId };
  });
}
