import { and, asc, desc, eq, gte, inArray, ne, or, sql } from 'drizzle-orm';
import { env } from '$env/dynamic/private';
import { instantDateKey } from '$lib/time/zoned';
import type { CoreCtx } from '$server/auth/core-ctx';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { finSettings } from '$server/db/pg-finance-schema';
import {
  stkCheckpointSkips,
  stkCountLines,
  stkCounts,
  stkEntries,
  stkLedger,
} from '$server/db/pg-schema/stock';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { binKey } from './stock.logic';

export function stockCheckpointsEnabled(orgId: string): boolean {
  return (
    !!orgId &&
    orgId !== '*' &&
    (env.HUB_STOCK_CHECKPOINT_135_ORG_IDS ?? '').split(',').some((id) => id.trim() === orgId)
  );
}

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export async function checkpointBookingFacts(tx: CoreTx, orgId: string, bookingId: string) {
  if (!UUID.test(bookingId)) return null;
  const [booking] = await tx
    .select({
      startTime: schedBookings.startTime,
      productId: schedBookings.productId,
      metadata: schedBookings.metadata,
    })
    .from(schedBookings)
    .where(and(eq(schedBookings.orgId, orgId), eq(schedBookings.id, bookingId)));
  return booking ?? null;
}

export async function stockCheckpointTimeZone(tx: CoreTx, orgId: string): Promise<string> {
  const [settings] = await tx
    .select({ timeZone: finSettings.timezone })
    .from(finSettings)
    .where(eq(finSettings.orgId, orgId));
  if (settings?.timeZone) {
    try {
      instantDateKey(new Date(0), settings.timeZone);
      return settings.timeZone;
    } catch {
      // Old finance settings can predate timezone validation.
    }
  }
  return 'America/Lima';
}

const countLineParent = and(
  eq(stkCounts.orgId, stkCountLines.orgId),
  eq(stkCounts.id, stkCountLines.countId),
  eq(stkCounts.warehouseId, stkCountLines.warehouseId),
);

export async function checkpointsForBins(
  tx: CoreTx,
  orgId: string,
  keys: Iterable<string>,
  physicalAt?: Date,
) {
  const pairs = [...new Set(keys)].map((k) => {
    const [itemId, warehouseId] = k.split(':');
    return and(eq(stkCountLines.itemId, itemId), eq(stkCountLines.warehouseId, warehouseId));
  });
  if (pairs.length === 0) return new Map<string, Checkpoint>();
  const rows = await tx
    .selectDistinctOn([stkCountLines.itemId, stkCountLines.warehouseId], {
      itemId: stkCountLines.itemId,
      warehouseId: stkCountLines.warehouseId,
      countLineId: stkCountLines.id,
      countId: stkCounts.id,
      humanId: stkCounts.humanId,
      countedAt: stkCounts.countedAt,
    })
    .from(stkCountLines)
    .innerJoin(stkCounts, countLineParent)
    .where(
      and(
        eq(stkCountLines.orgId, orgId),
        eq(stkCounts.orgId, orgId),
        eq(stkCounts.status, 'locked'),
        or(...pairs),
        physicalAt ? gte(stkCounts.countedAt, physicalAt) : undefined,
      ),
    )
    .orderBy(
      asc(stkCountLines.itemId),
      asc(stkCountLines.warehouseId),
      desc(stkCounts.countedAt),
      desc(stkCounts.id),
    );
  return new Map(rows.map((row) => [binKey(row.itemId, row.warehouseId), row]));
}

type Checkpoint = {
  itemId: string;
  warehouseId: string;
  countLineId: string;
  countId: string;
  humanId: string;
  countedAt: Date;
};

/** Read-only. A posting decision must be refreshed under the stock write gate. */
export async function checkpointFor(
  tx: CoreTx,
  orgId: string,
  itemId: string,
  warehouseId: string,
  physicalTime: Date,
): Promise<{ countId: string; countedAt: Date } | null> {
  if (!stockCheckpointsEnabled(orgId)) return null;
  const key = binKey(itemId, warehouseId);
  const covered = (await checkpointsForBins(tx, orgId, [key], physicalTime)).get(key);
  return covered ? { countId: covered.countId, countedAt: covered.countedAt } : null;
}

export async function systemQtyAt(
  tx: CoreTx,
  orgId: string,
  warehouseId: string,
  itemIds: string[],
  at: Date,
  opts: { excludeEntryId?: string } = {},
): Promise<Map<string, string>> {
  const result = new Map(itemIds.map((id) => [id, '0']));
  if (result.size === 0) return result;
  const rows = await tx
    .select({ itemId: stkLedger.itemId, qty: sql<string>`sum(${stkLedger.qtyDelta})::text` })
    .from(stkLedger)
    .innerJoin(
      stkEntries,
      and(eq(stkEntries.orgId, stkLedger.orgId), eq(stkEntries.id, stkLedger.entryId)),
    )
    .where(
      and(
        eq(stkLedger.orgId, orgId),
        eq(stkLedger.warehouseId, warehouseId),
        inArray(stkLedger.itemId, itemIds),
        sql`coalesce(${stkEntries.physicalAt}, ${stkEntries.postedAt}, ${stkLedger.postedAt}) <= ${at.toISOString()}::timestamptz`,
        opts.excludeEntryId ? ne(stkLedger.entryId, opts.excludeEntryId) : undefined,
      ),
    )
    .groupBy(stkLedger.itemId);
  for (const row of rows) result.set(row.itemId, row.qty);
  return result;
}

export type StockCheckpointSkip = typeof stkCheckpointSkips.$inferInsert;

export async function recordSkips(tx: CoreTx, skips: StockCheckpointSkip[]) {
  if (skips.length) await tx.insert(stkCheckpointSkips).values(skips);
}

export async function checkpointsForEntry(tx: CoreTx, orgId: string, entryId: string) {
  return tx
    .select({
      id: stkCheckpointSkips.id,
      countId: stkCounts.id,
      humanId: stkCounts.humanId,
      countedAt: stkCounts.countedAt,
      itemId: stkCheckpointSkips.itemId,
      warehouseId: stkCheckpointSkips.warehouseId,
      qtyDelta: stkCheckpointSkips.qtyDelta,
      phase: stkCheckpointSkips.phase,
    })
    .from(stkCheckpointSkips)
    .innerJoin(
      stkCountLines,
      and(eq(stkCountLines.id, stkCheckpointSkips.countLineId), eq(stkCountLines.orgId, orgId)),
    )
    .innerJoin(stkCounts, countLineParent)
    .where(and(eq(stkCheckpointSkips.orgId, orgId), eq(stkCheckpointSkips.entryId, entryId)))
    .orderBy(asc(stkCheckpointSkips.id));
}

/** Read skip receipts from an already tenant-scoped entry, including after feature disable. */
export async function stockEntryCheckpointHistory(
  ctx: CoreCtx,
  entry: { id: string; physicalAt: Date | null },
) {
  if (!entry.physicalAt && !stockCheckpointsEnabled(ctx.tenantId)) return null;
  return withOrgCore(ctx, async (tx) => {
    const skips = await checkpointsForEntry(tx, ctx.tenantId, entry.id);
    return skips.length
      ? { skips, timeZone: await stockCheckpointTimeZone(tx, ctx.tenantId) }
      : null;
  });
}
