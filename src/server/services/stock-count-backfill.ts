import { and, eq, sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  stkBins,
  stkCountLines,
  stkCounts,
  stkEntries,
  stkLedger,
  stkItems,
  stkWarehouses,
} from '$server/db/pg-schema/stock';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { nextSerialId } from './naming-series';
import {
  resolveFreshOperatorCapabilitiesForWriteInTransaction,
  resolveFreshCapabilitiesReadOnlyInTransaction,
} from './rbac.service';
import { lockStockWrite } from './stock.service';
import { checkpointsForBins, systemQtyAt } from './stock-checkpoints';
import { binKey } from './stock.logic';

const SOURCE = 'STE-2026-00694';
const COUNTED_AT = new Date('2026-11-18T21:00:00Z');
const ITEMS: readonly { name: string; qty: string; note?: string }[] = [
  { name: 'Toxina Botulinica Dysport', qty: '1500' },
  { name: 'Toxina Botulinica INIBO', qty: '641', note: 'aprox' },
  { name: 'HA Saypha Filler', qty: '33' },
  { name: 'HA Saypha Volume Plus', qty: '78' },
  { name: 'HA Saypha Volume', qty: '31' },
  { name: 'Acido Desoxicolico', qty: '302' },
];

const normalName = (name: string) =>
  name.normalize('NFD').replace(/\p{M}/gu, '').trim().replace(/\s+/g, ' ').toLowerCase();

// Stock writes round to four places. Refuse out-of-contract precision instead of rounding historical evidence.
function quantityUnits(value: string): bigint {
  const result = /^(-?)(\d+)(?:\.(\d{1,4})0*)?$/.exec(value);
  if (!result) throw new Error('unexpected precision in stock history');
  const units = BigInt(result[2]) * 10_000n + BigInt((result[3] ?? '').padEnd(4, '0'));
  return result[1] ? -units : units;
}

function exactlyOne<T>(values: readonly T[], label: string): T {
  if (values.length !== 1) throw new Error(`expected one ${label}, found ${values.length}`);
  return values[0];
}

async function plan(tx: CoreTx, orgId: string, entryId: string) {
  const entry = exactlyOne(
    await tx
      .select()
      .from(stkEntries)
      .where(and(eq(stkEntries.orgId, orgId), eq(stkEntries.id, entryId))),
    'stock entry',
  );
  const meta = entry.metadata as { countedAt?: unknown; reconciliation?: unknown };
  if (
    entry.humanId !== SOURCE ||
    entry.status !== 'submitted' ||
    entry.type !== 'adjustment' ||
    !entry.postedAt ||
    entry.postedAt < COUNTED_AT ||
    !meta.reconciliation ||
    typeof meta.countedAt !== 'string' ||
    Date.parse(meta.countedAt) !== COUNTED_AT.getTime()
  )
    throw new Error(`entry does not match the recorded ${SOURCE} reconciliation`);

  const warehouses = await tx
    .select({ id: stkWarehouses.id, name: stkWarehouses.name })
    .from(stkWarehouses)
    .where(eq(stkWarehouses.orgId, orgId));
  const warehouse = exactlyOne(
    warehouses.filter((w) => normalName(w.name) === 'almacen principal'),
    'Almacén Principal',
  );
  const items = await tx
    .select({ id: stkItems.id, name: stkItems.name })
    .from(stkItems)
    .where(and(eq(stkItems.orgId, orgId), eq(stkItems.isStockItem, true)));
  const targets = ITEMS.map((item) => ({
    ...item,
    itemId: exactlyOne(
      items.filter((i) => normalName(i.name) === normalName(item.name)),
      item.name,
    ).id,
  }));
  const expectedIds = new Set(targets.map((item) => item.itemId));
  const adjustment = await tx
    .select({
      warehouseId: stkLedger.warehouseId,
      itemId: stkLedger.itemId,
      delta: sql<string>`sum(${stkLedger.qtyDelta})::text`,
    })
    .from(stkLedger)
    .where(and(eq(stkLedger.orgId, orgId), eq(stkLedger.entryId, entry.id)))
    .groupBy(stkLedger.warehouseId, stkLedger.itemId);
  if (
    !adjustment.length ||
    adjustment.some((row) => row.warehouseId !== warehouse.id || !expectedIds.has(row.itemId))
  )
    throw new Error('adjustment has missing or unexpected stock legs');
  const byItem = new Map(adjustment.map((row) => [row.itemId, row.delta]));
  const [existing] = await tx
    .select()
    .from(stkCounts)
    .where(and(eq(stkCounts.orgId, orgId), eq(stkCounts.adjustmentEntryId, entry.id)));
  if (existing) {
    const lines = await tx
      .select()
      .from(stkCountLines)
      .where(and(eq(stkCountLines.orgId, orgId), eq(stkCountLines.countId, existing.id)));
    if (
      existing.status !== 'locked' ||
      existing.warehouseId !== warehouse.id ||
      existing.countedAt.getTime() !== COUNTED_AT.getTime() ||
      entry.physicalAt?.getTime() !== COUNTED_AT.getTime() ||
      lines.length !== targets.length ||
      targets.some(
        (item) =>
          !lines.some(
            (line) =>
              line.itemId === item.itemId &&
              line.countedQty !== null &&
              quantityUnits(line.countedQty) === quantityUnits(item.qty),
          ),
      )
    )
      throw new Error('the existing count does not match the six verified items');
    return { state: 'already_registered', count: existing.humanId } as const;
  }
  if (entry.physicalAt) throw new Error('the adjustment already has an unexplained physical time');
  const prior = await checkpointsForBins(
    tx,
    orgId,
    targets.map((item) => binKey(item.itemId, warehouse.id)),
  );
  if (prior.size) throw new Error('these bins already have a locked count');

  const before = await systemQtyAt(tx, orgId, warehouse.id, [...expectedIds], COUNTED_AT, {
    excludeEntryId: entry.id,
  });
  const rows = targets.map((item) => ({
    ...item,
    system: before.get(item.itemId) ?? '0',
    adjustment: byItem.get(item.itemId) ?? '0',
  }));
  const mismatches = rows.filter(
    (item) =>
      quantityUnits(item.qty) - quantityUnits(item.system) !== quantityUnits(item.adjustment),
  );
  if (mismatches.length)
    throw new Error(
      `the count and ledger disagree for ${mismatches.map((item) => item.name).join(', ')}`,
    );

  const balances = await tx
    .select({ itemId: stkLedger.itemId, qty: sql<string>`sum(${stkLedger.qtyDelta})::text` })
    .from(stkLedger)
    .where(and(eq(stkLedger.orgId, orgId), eq(stkLedger.warehouseId, warehouse.id)))
    .groupBy(stkLedger.itemId);
  const bins = await tx
    .select({ itemId: stkBins.itemId, qty: stkBins.qty })
    .from(stkBins)
    .where(and(eq(stkBins.orgId, orgId), eq(stkBins.warehouseId, warehouse.id)));
  for (const id of expectedIds) {
    if (
      quantityUnits(balances.find((row) => row.itemId === id)?.qty ?? '0') !==
      quantityUnits(bins.find((row) => row.itemId === id)?.qty ?? '0')
    )
      throw new Error('ledger and materialized bin balances disagree');
  }
  return {
    state: 'ready',
    entryId: entry.id,
    warehouseId: warehouse.id,
    countedAt: COUNTED_AT,
    rows,
  } as const;
}

/** Dry run is read-only at the transaction boundary. Apply uses exactly the same plan under the stock gate. */
export async function registerHistoricalStockCount(ctx: CoreCtx, entryId: string, apply: boolean) {
  const { tenantId: orgId, profileId } = ctx;
  if (!profileId) throw new Error('a verified owner profile is required');
  return withOrgCore(ctx, async (tx) => {
    if (apply) await lockStockWrite(tx, ctx);
    else {
      const [settings] = await tx.execute<{ readOnly: string }>(
        sql`select current_setting('transaction_read_only') as "readOnly"`,
      );
      if (settings?.readOnly !== 'on') throw new Error('preview requires a read-only transaction');
    }
    const authority = await (
      apply
        ? resolveFreshOperatorCapabilitiesForWriteInTransaction
        : resolveFreshCapabilitiesReadOnlyInTransaction
    )(tx, orgId, profileId);
    if (
      authority.membershipRole !== 'owner' ||
      authority.roles.join(',') !== authority.realRoles.join(',')
    )
      throw new Error(
        'the organization owner must register the historic count without role simulation',
      );
    const proposed = await plan(tx, orgId, entryId);
    if (!apply || proposed.state === 'already_registered') return proposed;

    const humanId = await nextSerialId(tx, orgId, 'CNT-.YYYY.-', proposed.countedAt);
    const [count] = await tx
      .insert(stkCounts)
      .values({
        orgId,
        humanId,
        warehouseId: proposed.warehouseId,
        countedAt: proposed.countedAt,
        createdBy: profileId,
        metadata: { backfillOf: proposed.entryId },
      })
      .returning({ id: stkCounts.id });
    if (!count) throw new Error('count was not created');
    await tx
      .insert(stkCountLines)
      .values(
        proposed.rows.map((row) => ({
          orgId,
          countId: count.id,
          itemId: row.itemId,
          warehouseId: proposed.warehouseId,
          countedQty: row.qty,
          systemQty: row.system,
          note: row.note,
        })),
      );
    await tx
      .update(stkEntries)
      .set({ physicalAt: proposed.countedAt })
      .where(and(eq(stkEntries.orgId, orgId), eq(stkEntries.id, entryId)));
    await tx
      .update(stkCounts)
      .set({
        status: 'locked',
        lockedBy: profileId,
        lockedAt: new Date(),
        adjustmentEntryId: entryId,
      })
      .where(and(eq(stkCounts.orgId, orgId), eq(stkCounts.id, count.id)));
    return { state: 'registered', count: humanId, entryId } as const;
  });
}
