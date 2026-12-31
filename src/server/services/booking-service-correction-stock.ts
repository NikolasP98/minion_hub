import { and, eq, inArray, sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { CoreTx } from '$server/db/with-org-core';
import type { SchedBooking } from '$server/db/pg-scheduling-schema';
import { stkAccruals, stkBins, stkEntries, stkItems, stkLedger } from '$server/db/pg-schema/stock';
import { checkpointsForBins, checkpointsForEntry } from './stock-checkpoints';
import {
  planBookingReservationInTx,
  releaseAccrualsInTx,
  replaceOpenBookingReservationInTx,
} from './stock-accruals.service';
import { settleCheckpointBookingAccruals } from './stock-booking-settlement';
import {
  assertStockWriteGuard,
  cancelEntryInTx,
  createServiceIssueInTx,
  submitEntryInTx,
  type StockWriteGuard,
} from './stock.service';
import { binKey, round4 } from './stock.logic';
import { clearBookingShortageInTx, clearIssueCancelledInTx } from './stock-shortage';
import {
  BookingCorrectionError,
  equalCorrectionQuantities,
  planCorrectionStock,
  type BookingCorrectionTarget,
  type CorrectionQty,
} from './booking-service-correction.logic';
import type { Actor } from './pos/actor';

function refuse(message: string): never {
  throw new BookingCorrectionError('manual_review', { cause: message });
}

async function readBookingStock(tx: CoreTx, ctx: CoreCtx, booking: SchedBooking) {
  const orgId = ctx.tenantId;
  const accruals = await tx
    .select()
    .from(stkAccruals)
    .where(
      and(
        eq(stkAccruals.orgId, orgId),
        eq(stkAccruals.source, 'booking'),
        eq(stkAccruals.sourceId, booking.id),
      ),
    )
    .orderBy(stkAccruals.id);
  const entries = await tx
    .select()
    .from(stkEntries)
    .where(
      and(
        eq(stkEntries.orgId, orgId),
        sql`${stkEntries.metadata}->>'source' = 'booking'`,
        sql`${stkEntries.metadata}->>'sourceId' = ${booking.id}`,
      ),
    )
    .orderBy(stkEntries.id);
  const active = entries.filter((row) => row.status !== 'cancelled');
  if (active.length > 1) refuse('multiple_booking_movements');
  const itemEntries = new Map<string, CorrectionQty[]>();
  const ledger = entries.length
    ? await tx
        .select({
          entryId: stkLedger.entryId,
          itemId: stkLedger.itemId,
          warehouseId: stkLedger.warehouseId,
          qtyDelta: stkLedger.qtyDelta,
        })
        .from(stkLedger)
        .where(
          and(
            eq(stkLedger.orgId, orgId),
            inArray(
              stkLedger.entryId,
              entries.map((row) => row.id),
            ),
          ),
        )
        .orderBy(stkLedger.id)
    : [];
  const stale: string[] = [];
  let issue: { id: string; quantities: CorrectionQty[]; postedAt: Date } | null = null;
  let draft: string | null = null;
  for (const entry of entries) {
    if ((await checkpointsForEntry(tx, orgId, entry.id)).length) refuse('counted_stock');
    const rows = ledger.filter((row) => row.entryId === entry.id);
    const owned = accruals.filter(
      (row) => row.status === 'realized' && row.realizedEntryId === entry.id,
    );
    if (entry.status === 'cancelled' && !owned.length) continue;
    const product = (entry.metadata as { finProductId?: unknown } | null)?.finProductId;
    if (entry.type !== 'issue' || !product || product !== booking.productId)
      refuse('unverified_booking_movement');
    if (entry.status === 'draft') {
      if (rows.length || owned.length) refuse('draft_has_stock_effect');
      draft = entry.id;
      continue;
    }
    if (entry.status !== 'submitted' && entry.status !== 'cancelled')
      refuse('unverified_booking_movement');
    const outs = rows
      .filter((row) => Number(row.qtyDelta) < 0)
      .map((row) => ({
        itemId: row.itemId,
        warehouseId: row.warehouseId,
        qty: String(-Number(row.qtyDelta)),
      }));
    const ins = rows
      .filter((row) => Number(row.qtyDelta) > 0)
      .map((row) => ({ itemId: row.itemId, warehouseId: row.warehouseId, qty: row.qtyDelta }));
    if (
      !outs.length ||
      !equalCorrectionQuantities(
        outs,
        owned.map((row) => ({
          itemId: row.itemId,
          warehouseId: row.warehouseId,
          qty: row.realizedQty ?? '',
        })),
      )
    )
      refuse('accrual_ledger_mismatch');
    itemEntries.set(entry.id, outs);
    if (entry.status === 'cancelled') {
      if (!equalCorrectionQuantities(outs, ins)) refuse('uncertain_reversal');
      stale.push(...owned.map((row) => row.id));
    } else {
      if (ins.length || accruals.some((row) => row.status === 'open'))
        refuse('unverified_booking_movement');
      if (!entry.postedAt) refuse('unverified_posting_date');
      issue = { id: entry.id, quantities: outs, postedAt: entry.postedAt };
    }
  }
  if (
    accruals.some(
      (row) =>
        row.status === 'realized' &&
        (!row.realizedEntryId || !itemEntries.has(row.realizedEntryId)),
    )
  )
    refuse('unverified_stock_link');
  const warehouses = new Set(
    accruals.filter((row) => row.status !== 'released').map((row) => row.warehouseId),
  );
  if (warehouses.size > 1) refuse('multiple_warehouses');
  return {
    bookingId: booking.id,
    accruals,
    issue,
    draft,
    stale,
    warehouse: [...warehouses][0] ?? null,
    snapshot: {
      accruals: accruals.map((row) => [
        row.id,
        row.status,
        row.itemId,
        row.warehouseId,
        row.qty,
        row.realizedQty,
        row.realizedEntryId,
      ]),
      entries: entries.map((row) => [row.id, row.status, row.updatedAt.toISOString()]),
      ledger,
    },
  };
}

async function refuseDetachedIssue(
  tx: CoreTx,
  ctx: CoreCtx,
  booking: SchedBooking,
  quantities: CorrectionQty[],
  now: Date,
) {
  const itemIds = [...new Set(quantities.map((row) => row.itemId))];
  if (!itemIds.length) return;
  const [movement] = await tx
    .select({ id: stkEntries.id })
    .from(stkEntries)
    .innerJoin(
      stkLedger,
      and(eq(stkLedger.orgId, ctx.tenantId), eq(stkLedger.entryId, stkEntries.id)),
    )
    .where(
      and(
        eq(stkEntries.orgId, ctx.tenantId),
        eq(stkEntries.type, 'issue'),
        eq(stkEntries.status, 'submitted'),
        inArray(stkLedger.itemId, itemIds),
        sql`${stkLedger.qtyDelta} < 0`,
        sql`${stkEntries.metadata}->>'source' is distinct from 'booking'`,
        sql`coalesce(${stkEntries.physicalAt}, ${stkEntries.postedAt}) between ${booking.startTime.toISOString()}::timestamptz and ${now.toISOString()}::timestamptz`,
        sql`((${stkEntries.partyId} is not null and ${stkEntries.partyId} = ${booking.partyId}::uuid)
        or (${stkEntries.partyId} is null and (${stkEntries.metadata}->>'source' is null
          or ${stkEntries.metadata}->>'source' = 'service')))`,
      ),
    )
    .limit(1);
  if (movement) refuse('potential_detached_issue');
}

export async function planBookingCorrectionStockInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: {
    mode: BookingCorrectionTarget['mode'];
    original: SchedBooking;
    replacement: SchedBooking | null;
    target: { productId: string; title: string };
    now: Date;
    recipeAnswers?: BookingCorrectionTarget['choices'];
  },
) {
  const { original, replacement, target, mode, now } = input;
  const keep = replacement ?? original;
  const first = await readBookingStock(tx, ctx, original);
  const second = replacement ? await readBookingStock(tx, ctx, replacement) : null;
  const targetBefore = second ?? first;
  // A stale, post-commit checkout or completion must not bring back a released reservation.
  const reservation = await planBookingReservationInTx(tx, ctx, {
    bookingId: keep.id,
    productId: target.productId,
    warehouseId: targetBefore.warehouse,
    recipeAnswers: input.recipeAnswers,
  });
  // The preview and its hash show the recipe only: a new movement alone must not make them stale.
  const recipe = reservation.map(({ ledgerPosition: _internal, ...row }) => row);
  const action = planCorrectionStock({
    mode,
    completed: original.status === 'completed',
    original: first.issue,
    replacement: second?.issue ?? null,
    recipe,
  });
  if (!action.reserve && !action.retain)
    await refuseDetachedIssue(tx, ctx, keep, [...recipe, ...targetBefore.accruals], now);
  const affected = [
    ...(first.issue?.quantities ?? []),
    ...(second?.issue?.quantities ?? []),
    ...recipe,
  ];
  const keys = [...new Set(affected.map((line) => binKey(line.itemId, line.warehouseId)))];
  if (
    (
      await checkpointsForBins(
        tx,
        ctx.tenantId,
        keys,
        new Date(Math.min(original.startTime.getTime(), keep.startTime.getTime())),
      )
    ).size
  )
    refuse('counted_stock');
  const items = [...new Set(affected.map((line) => line.itemId))];
  const bins = items.length
    ? await tx
        .select({
          itemId: stkBins.itemId,
          warehouseId: stkBins.warehouseId,
          qty: stkBins.qty,
          valuationRate: stkBins.valuationRate,
        })
        .from(stkBins)
        .where(and(eq(stkBins.orgId, ctx.tenantId), inArray(stkBins.itemId, items)))
        .orderBy(stkBins.itemId, stkBins.warehouseId)
    : [];
  const onHand = new Map(bins.map((bin) => [binKey(bin.itemId, bin.warehouseId), Number(bin.qty)]));
  if (action.reverse && first.issue)
    for (const line of first.issue.quantities) {
      const key = binKey(line.itemId, line.warehouseId);
      onHand.set(key, round4((onHand.get(key) ?? 0) + Number(line.qty)));
    }
  if (action.issue || action.reserve)
    for (const row of recipe) {
      const available = onHand.get(binKey(row.itemId, row.warehouseId)) ?? 0;
      if (available < Number(row.qty)) {
        const [item] = await tx
          .select({ name: stkItems.name })
          .from(stkItems)
          .where(and(eq(stkItems.orgId, ctx.tenantId), eq(stkItems.id, row.itemId)));
        throw new BookingCorrectionError('negative_stock', {
          itemId: row.itemId,
          item: item?.name ?? row.itemId,
          requested: row.qty,
          available,
        });
      }
    }
  return {
    action,
    first,
    second,
    recipe,
    reservation,
    keep,
    target,
    snapshot: { first: first.snapshot, second: second?.snapshot ?? null, recipe, bins },
  };
}

export async function applyBookingCorrectionStockInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  input: Awaited<ReturnType<typeof planBookingCorrectionStockInTx>>,
  actor: Actor,
) {
  assertStockWriteGuard(tx, ctx, guard);
  const { action, first, second, keep, recipe, reservation, target } = input;
  if (action.reverse) await cancelEntryInTx(tx, ctx, guard, action.reverse, actor);
  const orgId = ctx.tenantId;
  const now = new Date();
  for (const state of [first, second]) {
    if (!state) continue;
    // D9 covers new cancellations. A verified legacy reversal can still have
    // realized rows, so release exactly those proved by the plan above.
    if (state.stale.length)
      await tx
        .update(stkAccruals)
        .set({ status: 'released', releasedAt: now, updatedAt: now })
        .where(
          and(
            eq(stkAccruals.orgId, orgId),
            eq(stkAccruals.status, 'realized'),
            inArray(stkAccruals.id, state.stale),
          ),
        );
    if (state.draft)
      await tx
        .update(stkEntries)
        .set({ status: 'cancelled', updatedAt: now })
        .where(
          and(
            eq(stkEntries.orgId, orgId),
            eq(stkEntries.id, state.draft),
            eq(stkEntries.status, 'draft'),
          ),
        );
  }
  // The corrected service has other supplies; a retained replacement keeps its own shortage.
  await clearBookingShortageInTx(tx, orgId, first.bookingId);
  if (second && !action.retain) await clearBookingShortageInTx(tx, orgId, second.bookingId);
  if (second && first.bookingId !== keep.id)
    await releaseAccrualsInTx(tx, ctx, 'booking', first.bookingId);
  if (action.retain) return { entryId: null, archivedAccruals: [] };
  const archivedAccruals = await replaceOpenBookingReservationInTx(
    tx,
    ctx,
    guard,
    keep.id,
    reservation,
    {
      archiveReleasedOverlap: true,
    },
  );
  if (!action.issue) return { entryId: null, archivedAccruals };
  // The corrected service issues its own supplies below: the reversed entry is settled.
  await clearIssueCancelledInTx(tx, orgId, keep.id);
  const warehouseId = recipe[0]?.warehouseId;
  if (!warehouseId) refuse('no_warehouse');
  const entry = await createServiceIssueInTx(tx, ctx, guard, {
    finProductId: target.productId,
    quantity: 1,
    warehouseId,
    partyId: keep.partyId,
    lines: recipe.map((row) => ({
      itemId: row.itemId,
      qty: Number(row.qty),
      qtyConsumption: Number(row.qtyConsumption),
    })),
    source: 'booking',
    sourceId: keep.id,
    note: target.title,
    actor,
  });
  await submitEntryInTx(tx, ctx, guard, entry.id, actor);
  const count = await settleCheckpointBookingAccruals(tx, orgId, keep.id, entry.id);
  if (count !== recipe.length) refuse('stock_result_changed');
  return { entryId: entry.id, archivedAccruals };
}
