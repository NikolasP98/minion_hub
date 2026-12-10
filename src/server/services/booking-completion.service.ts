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
import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { currentAmbientOrgTx } from '$server/db/ambient-org-tx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { stkAccruals, stkConsumption, stkItems } from '$server/db/pg-schema/stock';
import { withOrgCore, withOrgCoreTransaction, type CoreTx } from '$server/db/with-org-core';
import { liveSaleMarkInTx } from './pos/sale-appointments';
import {
  patchBookingInTx,
  setBookingStatusInTx,
  type BookingPatch,
} from './scheduling-bookings.service';
import {
  bookingStockCheckpointsInTx,
  defaultWarehouseInTx,
  realizeAccrualsInTx,
  type RealizeResult,
} from './stock-accruals.service';
import { stockCheckpointsEnabled } from './stock-checkpoints';
import { findEntryBySourceInTx, lockStockWrite, type Actor } from './stock.service';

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

/** Everything a completion's effect depends on, read from one transaction. */
async function completionFactsInTx(tx: CoreTx, ctx: CoreCtx, bookingId: string, lock: boolean) {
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
  const open = await tx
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
  const saleMark = await liveSaleMarkInTx(tx, orgId, booking.id);
  const warehouseId = open[0]?.warehouseId ?? (await defaultWarehouseInTx(tx, orgId));
  const checkpoints =
    !saleMark && stockCheckpointsEnabled(orgId)
      ? await bookingStockCheckpointsInTx(tx, orgId, booking.id, open)
      : null;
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
  return { booking, open, defaults, saleMark, warehouseId, checkpoints, revision };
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
 */
export function previewCompletion(ctx: CoreCtx, bookingId: string, opts: { stockRows: boolean }) {
  return withCompletionSnapshot(ctx, async (tx) => {
    const f = await completionFactsInTx(tx, ctx, bookingId, false);
    if (!f) return null;
    const show = opts.stockRows;
    return {
      bookingId: f.booking.id,
      status: f.booking.status,
      title: f.booking.title,
      productId: f.booking.productId,
      completionRevision: f.revision,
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
      ...(show && f.checkpoints ? { checkpoints: f.checkpoints } : {}),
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

/**
 * The one completion command (scheduling, POS and gateway). Refuses a stale or
 * missing revision, rows outside the previewed items, or a warehouse other than
 * the previewed one, before any write. Returns null when the booking is not in
 * this org. A `BookingTransitionError` (closed booking) rolls back too.
 */
export function completeBooking(
  ctx: CoreCtx,
  input: CompleteBookingInput,
): Promise<RealizeResult | null> {
  return withOrgCore(ctx, async (tx) => {
    const guard = await lockStockWrite(tx, ctx);
    const f = await completionFactsInTx(tx, ctx, input.bookingId, true);
    if (!f) return null;
    if (!input.completionRevision || input.completionRevision !== f.revision)
      throw new CompletionStaleError();
    const allowed = new Set([...f.open, ...f.defaults].map((r) => r.itemId));
    if (input.lines?.some((l) => !allowed.has(l.itemId)))
      throw new CompletionStaleError('a confirmed row is not part of this appointment: reload');
    if (input.warehouseId && input.warehouseId !== f.warehouseId)
      throw new CompletionStaleError('the warehouse changed: reload and confirm again');
    const { booking } = f;
    if (booking.status !== 'completed')
      await setBookingStatusInTx(tx, ctx, booking.id, 'completed', { actor: input.actor });
    return realizeAccrualsInTx(tx, ctx, guard, {
      source: 'booking',
      sourceId: booking.id,
      lines: input.lines ?? null,
      ...(input.expectedCheckpointItems
        ? { expectedCheckpointItems: input.expectedCheckpointItems }
        : {}),
      warehouseId: f.warehouseId,
      finProductId: booking.productId,
      partyId: booking.partyId,
      note: `Booking: ${booking.title}`,
      actor: input.actor,
    });
  });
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
  input: { bookingId: string; patch: BookingPatch & { status: 'completed' }; actor: Actor },
) {
  return withOrgCore(ctx, async (tx) => {
    const guard = await lockStockWrite(tx, ctx);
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
    });
    return { booking, stockWarning: r.stockWarning };
  });
}
