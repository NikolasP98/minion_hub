import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { CoreTx } from '$server/db/with-org-core';
import { bgJobs } from '$server/db/pg-schema/bg-jobs';
import { stockWorkIntents } from '$server/db/pg-schema/stock-work-intents';
import { appModules } from '$server/db/pg-modules-schema';
import { sqlStateOf } from '$server/auth/active-operator-principal';
import { enqueueJobInTransaction } from './bg-runtime';
import { cancelPendingJobsTx } from './bg-job-cancellation';
import { PosError } from './pos/errors';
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

export async function stockWorkSwitchOnTx(tx: CoreTx, orgId: string): Promise<boolean> {
  const [module] = await tx
    .select({ enabled: appModules.enabled })
    .from(appModules)
    .where(and(eq(appModules.orgId, orgId), eq(appModules.moduleId, 'stock')));
  return module?.enabled !== false;
}

export async function hasRecordedSaleStockWorkTx(tx: CoreTx, orgId: string, ticketId: string) {
  const [intent] = await tx
    .select({ state: stockWorkIntents.state })
    .from(stockWorkIntents)
    .where(
      and(
        eq(stockWorkIntents.orgId, orgId),
        eq(stockWorkIntents.source, 'pos'),
        eq(stockWorkIntents.sourceId, ticketId),
      ),
    );
  return Boolean(intent && intent.state !== 'superseded');
}

/** The terminal intent is authoritative even if an active worker already owns its queue row. */
export async function retireProspectiveStockWorkTx(tx: CoreTx, orgId: string): Promise<string[]> {
  const rows = await tx
    .update(stockWorkIntents)
    .set({ state: 'superseded', error: 'module_disabled', updatedAt: new Date() })
    .where(
      and(
        eq(stockWorkIntents.orgId, orgId),
        eq(stockWorkIntents.source, 'booking'),
        eq(stockWorkIntents.state, 'pending'),
        sql`${stockWorkIntents.payload}->>'kind' = 'booking_accrue'`,
      ),
    )
    .returning({ jobId: stockWorkIntents.jobId });
  return rows.map(({ jobId }) => jobId);
}

export async function cancelAvailableStockWorkJobsTx(tx: CoreTx, orgId: string, ids: string[]) {
  if (!ids.length) return;
  const scope = and(eq(bgJobs.tenantId, orgId), eq(bgJobs.type, 'booking_stock'))!;
  // The switch already owns organization policy. A worker may hold a queue row while waiting
  // for policy, so skip that row here. The worker will finalize it from the terminal intent.
  const available = tx
    .select({ id: bgJobs.id })
    .from(bgJobs)
    .where(and(scope, inArray(bgJobs.id, ids), inArray(bgJobs.status, ['queued', 'running'])))
    .for('update', { skipLocked: true });
  await cancelPendingJobsTx(tx, and(scope, inArray(bgJobs.id, available))!, 'module_disabled');
}

/** Also keeps a cost correction out until this transaction ends, in the same statement. */
export async function stockWorkEnabledInTx(tx: CoreTx, ctx: Pick<CoreCtx, 'tenantId'>) {
  const [module] = await tx
    .select({
      enabled: sql<boolean>`coalesce((select ${appModules.enabled} from ${appModules} where ${and(eq(appModules.orgId, ctx.tenantId), eq(appModules.moduleId, 'stock'))}), true)`,
      free: sql<boolean>`pg_try_advisory_xact_lock_shared(${costRestatementKey(ctx.tenantId)})`,
    })
    .from(sql`(select 1) admission`);
  if (module?.free === false) await awaitCostRestatementInTx(tx, ctx.tenantId);
  return module?.enabled !== false;
}

const costRestatementKey = (orgId: string) =>
  sql`hashtextextended('minion:stock-cost-source:v1:' || lower(${orgId}::text), 0)`;

/** Turns a lock wait that ran out into the refusal the booking and till screens can show. */
export function refuseStockBusy(error: unknown): never {
  if (sqlStateOf(error) !== '55P03') throw error;
  throw new PosError(
    'The system is busy for a moment. Nothing was saved. Try again in a few seconds.',
    'stock_busy',
  );
}

/**
 * A cost correction of this organization is running. Wait for it, at most 5 s, then keep the next one
 * out until this transaction ends: after an activation the queued estimate must use the new rate.
 * The caller gets a clear refusal and nothing is stored, so the same booking or sale can be sent again.
 */
async function awaitCostRestatementInTx(tx: CoreTx, orgId: string) {
  const [before] = await tx.execute<{ timeout: string }>(
    sql`select current_setting('lock_timeout') as timeout, set_config('lock_timeout', '5s', true)`,
  );
  await tx
    .execute(sql`select pg_advisory_xact_lock_shared(${costRestatementKey(orgId)})`)
    .catch(refuseStockBusy);
  await tx.execute(sql`select set_config('lock_timeout', ${before?.timeout ?? '0'}, true)`);
}

const finite = z.string().refine((value) => Number.isFinite(Number(value)));
const positive = finite.refine((value) => Number(value) > 0);
// A position PostgreSQL cannot store is dropped: it must never cost the booking its estimate.
const ledgerPosition = z
  .string()
  .refine((value) => /^\d{1,19}$/.test(value) && BigInt(value) < 2n ** 63n)
  .optional()
  .catch(undefined);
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
        ledgerPosition,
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
  const rows = basis.rows.map(({ ledgerPosition: _internal, ...row }) => row);
  return { revision: intent.revision, rows, updatedAt: intent.updatedAt.toISOString() };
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

/** No stock of this sale is still out. The rule is in the function: the operator files use it too. */
export async function saleStockIsBackInTx(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  ticketId: string,
): Promise<boolean> {
  const [row] = await tx.execute<{ back: boolean }>(
    sql`select pos_sale_stock_is_back_v1(${ctx.tenantId}, ${ticketId}) as back`,
  );
  return row?.back === true;
}

/**
 * A voided sale needs no more stock work once none of its stock is still out. The caller holds the row
 * lock of the sale and has written the void, so nothing can post for it again. Otherwise the row stays
 * for a person, blocked: a worker of an earlier version closes any row it finds pending.
 */
export async function closeVoidedSaleStockWorkInTx(
  tx: CoreTx,
  ctx: Pick<CoreCtx, 'tenantId'>,
  ticketId: string,
): Promise<void> {
  const back = await saleStockIsBackInTx(tx, ctx, ticketId);
  await tx
    .update(stockWorkIntents)
    .set({
      state: back ? 'superseded' : 'blocked',
      error: back ? null : sql`coalesce(${stockWorkIntents.error}, 'void_stock_out')`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(stockWorkIntents.orgId, ctx.tenantId),
        eq(stockWorkIntents.source, 'pos'),
        eq(stockWorkIntents.sourceId, ticketId),
        inArray(stockWorkIntents.state, ['pending', 'blocked']),
      ),
    );
}
