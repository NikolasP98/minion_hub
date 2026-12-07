import { and, eq } from 'drizzle-orm';
import { stkAccruals, stkLedger } from '$server/db/pg-schema/stock';
import type { CoreTx } from '$server/db/with-org-core';
import { binKey, round4 } from './stock.logic';

/** Called under the stock gate when the issue is submitted. Ledger rows, not draft lines, decide what moved. */
export async function settleCheckpointBookingAccruals(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  entryId: string,
) {
  const open = await tx
    .select({
      id: stkAccruals.id,
      itemId: stkAccruals.itemId,
      warehouseId: stkAccruals.warehouseId,
    })
    .from(stkAccruals)
    .where(
      and(
        eq(stkAccruals.orgId, orgId),
        eq(stkAccruals.source, 'booking'),
        eq(stkAccruals.sourceId, bookingId),
        eq(stkAccruals.status, 'open'),
      ),
    );
  if (!open.length) return 0;
  const ledger = await tx
    .select({
      itemId: stkLedger.itemId,
      warehouseId: stkLedger.warehouseId,
      qty: stkLedger.qtyDelta,
      value: stkLedger.valueDelta,
    })
    .from(stkLedger)
    .where(and(eq(stkLedger.orgId, orgId), eq(stkLedger.entryId, entryId)));
  const moved = new Map<string, { qty: number; value: number }>();
  for (const row of ledger) {
    const key = binKey(row.itemId, row.warehouseId);
    const used = moved.get(key) ?? { qty: 0, value: 0 };
    moved.set(key, { qty: used.qty - Number(row.qty), value: used.value - Number(row.value) });
  }
  const now = new Date();
  let realized = 0;
  for (const row of open) {
    const used = moved.get(binKey(row.itemId, row.warehouseId));
    if (used) realized += 1;
    await tx
      .update(stkAccruals)
      .set(
        used
          ? {
              status: 'realized',
              realizedEntryId: entryId,
              realizedQty: String(round4(used.qty)),
              realizedValue: String(round4(used.value)),
              realizedAt: now,
              updatedAt: now,
            }
          : { status: 'released', releasedAt: now, updatedAt: now },
      )
      .where(
        and(
          eq(stkAccruals.orgId, orgId),
          eq(stkAccruals.id, row.id),
          eq(stkAccruals.status, 'open'),
        ),
      );
  }
  return realized;
}
