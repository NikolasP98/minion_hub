import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { stkBins, stkItems, stkWarehouses } from '$server/db/pg-schema/stock';
import type { CoreTx } from '$server/db/with-org-core';

/** The org's flagged default warehouse, else its oldest active one, else null. */
export async function defaultWarehouseInTx(tx: CoreTx, orgId: string): Promise<string | null> {
  const rows = await tx
    .select({ id: stkWarehouses.id, isDefault: stkWarehouses.isDefault })
    .from(stkWarehouses)
    .where(and(eq(stkWarehouses.orgId, orgId), isNull(stkWarehouses.archivedAt)))
    .orderBy(asc(stkWarehouses.createdAt));
  return rows.find((w) => w.isDefault)?.id ?? rows[0]?.id ?? null;
}

/**
 * THE low-stock rule: an active item is low when the default warehouse holds its
 * reorder level or less. Units in other warehouses do not count, an item without
 * a level is never low, and an org without a warehouse has nothing to reorder into.
 */
export async function lowStockInTx(tx: CoreTx, orgId: string) {
  const warehouseId = await defaultWarehouseInTx(tx, orgId);
  if (!warehouseId) return [];
  const qty = sql<string>`coalesce(${stkBins.qty}, 0)`;
  return tx
    .select({
      itemId: stkItems.id,
      itemCode: stkItems.code,
      itemName: stkItems.name,
      warehouseId: stkWarehouses.id,
      warehouseName: stkWarehouses.name,
      qty,
      reorderLevel: sql<string>`${stkItems.reorderLevel}`,
    })
    .from(stkItems)
    .innerJoin(stkWarehouses, eq(stkWarehouses.id, warehouseId))
    .leftJoin(
      stkBins,
      and(
        eq(stkBins.orgId, orgId),
        eq(stkBins.itemId, stkItems.id),
        eq(stkBins.warehouseId, warehouseId),
      ),
    )
    .where(
      and(eq(stkItems.orgId, orgId), isNull(stkItems.archivedAt), lte(qty, stkItems.reorderLevel)),
    )
    .orderBy(asc(stkItems.name));
}
