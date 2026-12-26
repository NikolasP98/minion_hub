import { randomUUID } from 'node:crypto';
import { and, eq, inArray, notExists, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { CoreTx } from '$server/db/with-org-core';
import { stkEntries } from '$server/db/pg-schema/stock';
import { stockWorkIntents } from '$server/db/pg-schema/stock-work-intents';
import { appModules } from '$server/db/pg-modules-schema';
import { enqueueJobInTransaction } from './bg-runtime';
import type { PlannedAccrual } from './stock-accruals.service';

export type StockWorkPayload =
  | {
      kind: 'booking_accrue';
      eventTypeId: string;
      productId: string | null;
      rows: PlannedAccrual[];
      resolutionFailed?: true;
    }
  | { kind: 'booking_release' }
  | { kind: 'pos_post'; actorId: string | null };

export type StockWorkIdentity = { source: 'booking' | 'pos'; sourceId: string; revision: string };

export async function stockWorkEnabledInTx(tx: CoreTx, ctx: Pick<CoreCtx, 'tenantId'>) {
  const [module] = await tx
    .select({ enabled: appModules.enabled })
    .from(appModules)
    .where(and(eq(appModules.orgId, ctx.tenantId), eq(appModules.moduleId, 'stock')));
  return module?.enabled !== false;
}

const finite = z.string().refine((value) => Number.isFinite(Number(value)));
const positive = finite.refine((value) => Number(value) > 0);
// These are PostgreSQL identifiers, including existing imported UUID values;
// do not impose a new UUID version/variant restriction on stored domain IDs.
export const stockWorkIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
export const stockWorkPayloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('booking_release') }),
  z.object({ kind: z.literal('pos_post'), actorId: z.string().nullable() }),
  z.object({
    kind: z.literal('booking_accrue'),
    eventTypeId: stockWorkIdSchema,
    productId: stockWorkIdSchema.nullable(),
    resolutionFailed: z.literal(true).optional(),
    rows: z.array(
      z.object({
        orgId: z.string(),
        source: z.literal('booking'),
        sourceId: stockWorkIdSchema,
        finProductId: stockWorkIdSchema.nullable(),
        itemId: stockWorkIdSchema,
        warehouseId: stockWorkIdSchema,
        qtyConsumption: positive,
        qty: positive,
        estUnitCost: finite,
        estValue: finite,
      }),
    ),
  }),
]);

/** Read-only predecessor basis while creation bookkeeping is still pending. */
export async function readBookingStockWorkInTx(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  bookingId: string,
) {
  const [intent] = await tx
    .select()
    .from(stockWorkIntents)
    .where(
      and(
        eq(stockWorkIntents.orgId, ctx.tenantId),
        eq(stockWorkIntents.source, 'booking'),
        eq(stockWorkIntents.sourceId, bookingId),
      ),
    );
  return intent ?? null;
}

export async function pendingBookingStockBasisInTx(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  booking: { id: string; eventTypeId: string; productId: string | null },
) {
  const intent = await readBookingStockWorkInTx(tx, ctx, booking.id);
  if (intent?.state !== 'pending') return null;
  const parsed = stockWorkPayloadSchema.safeParse(intent?.payload);
  if (!intent || !parsed.success || parsed.data.kind !== 'booking_accrue') return null;
  const basis = parsed.data;
  if (
    basis.resolutionFailed ||
    basis.eventTypeId !== booking.eventTypeId ||
    basis.productId !== booking.productId ||
    basis.rows.some(
      (row) =>
        row.orgId !== ctx.tenantId ||
        row.sourceId !== booking.id ||
        row.finProductId !== basis.productId,
    )
  )
    return null;
  return { revision: intent.revision, rows: basis.rows, updatedAt: intent.updatedAt.toISOString() };
}

/** Caller owns the canonical booking/ticket row. Admission and queue share that transaction. */
export async function admitStockWorkInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  identity: Omit<StockWorkIdentity, 'revision'>,
  payload: StockWorkPayload,
): Promise<string | null> {
  const revision = randomUUID();
  // Org SQL runs as app_ledger, while the global queue is bookkeeping-only.
  // RESET ROLE temporarily returns to this trusted connection's login role;
  // retain the caller's exact role after enqueue, including on ordinary errors.
  const [scope] = await tx.execute<{ role: string; org: string | null }>(sql`
    select current_setting('role') as role, current_setting('app.current_org_id', true) as org
  `);
  if (!scope || scope.org !== ctx.tenantId) throw new Error('Stock intent scope unavailable');
  // Enabling stock later must not admit work for an operation accepted while
  // its stock integration was disabled.
  if (!(await stockWorkEnabledInTx(tx, ctx))) return null;
  let failed = false;
  let jobId: string;
  try {
    await tx.execute(sql`select set_config('role', 'none', true)`);
    jobId = await enqueueJobInTransaction(tx, {
      tenantId: ctx.tenantId,
      userId: ctx.profileId ?? null,
      type: 'booking_stock',
      refId: identity.sourceId,
      cursor: { ...identity, revision },
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await tx.execute(sql`select set_config('role', ${scope.role}, true)`);
    } catch (restoreError) {
      if (!failed) throw restoreError;
    }
  }
  await tx
    .insert(stockWorkIntents)
    .values({ orgId: ctx.tenantId, ...identity, revision, jobId, payload, state: 'pending' })
    .onConflictDoUpdate({
      target: [stockWorkIntents.orgId, stockWorkIntents.source, stockWorkIntents.sourceId],
      set: { revision, jobId, payload, state: 'pending', error: null, updatedAt: new Date() },
    });
  return jobId;
}

/** A synchronous, already-authorized stock write also settles/supersedes recovery atomically. */
// TODO(handoff): expose blocked prospective receipts through the operator recovery
// workflow in Hub #1177; its broader UI acceptance remains in minion-meta
// proposals/features/booking-stock-effects-after-commit.md Slice 1.
export async function settleStockWorkInTx(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  source: string,
  sourceId: string,
  state: 'settled' | 'superseded' | 'blocked' = 'settled',
  error: string | null = null,
  expectedKind?: StockWorkPayload['kind'],
): Promise<void> {
  if (source !== 'booking' && source !== 'pos') return;
  await tx
    .update(stockWorkIntents)
    .set({ state, error, updatedAt: new Date() })
    .where(
      and(
        eq(stockWorkIntents.orgId, ctx.tenantId),
        eq(stockWorkIntents.source, source),
        eq(stockWorkIntents.sourceId, sourceId),
        expectedKind ? sql`${stockWorkIntents.payload}->>'kind' = ${expectedKind}` : undefined,
      ),
    );
}

/**
 * A voided sale needs no more stock work once none of its issues is still posted: there never was one,
 * or a cancellation returned it in full. The caller holds the row lock of the sale and has written the
 * void, so nothing can post for it again. With an issue still posted the row stays as it is.
 */
export async function closeVoidedSaleStockWorkInTx(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  ticketId: string,
  stockEntryId: string | null,
): Promise<void> {
  const posted = tx
    .select({ id: stkEntries.id })
    .from(stkEntries)
    .where(
      and(
        eq(stkEntries.orgId, ctx.tenantId),
        eq(stkEntries.status, 'submitted'),
        or(
          stockEntryId ? eq(stkEntries.id, stockEntryId) : undefined,
          and(
            sql`${stkEntries.metadata}->>'source' = 'pos'`,
            sql`${stkEntries.metadata}->>'sourceId' = ${ticketId}`,
          ),
        ),
      ),
    );
  await tx
    .update(stockWorkIntents)
    .set({ state: 'superseded', error: null, updatedAt: new Date() })
    .where(
      and(
        eq(stockWorkIntents.orgId, ctx.tenantId),
        eq(stockWorkIntents.source, 'pos'),
        eq(stockWorkIntents.sourceId, ticketId),
        inArray(stockWorkIntents.state, ['pending', 'blocked']),
        notExists(posted),
      ),
    );
}
