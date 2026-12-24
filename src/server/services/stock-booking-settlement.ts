import { and, eq } from 'drizzle-orm';
import { stkAccruals } from '$server/db/pg-schema/stock';
import type { CoreTx } from '$server/db/with-org-core';
import { binKey } from './stock.logic';
import { operationalIssueValues, totalOperationalIssue } from './stock-cost-operational';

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
  const ledger = await operationalIssueValues(tx, orgId, entryId);
  const moved = totalOperationalIssue(ledger, (leg) => binKey(leg.itemId, leg.warehouseId));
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
              ...used,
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
