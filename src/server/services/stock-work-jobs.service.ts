import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getCoreDb } from '$server/db/pg-client';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { posTickets } from '$server/db/pg-pos-schema';
import { stkAccruals } from '$server/db/pg-schema/stock';
import { stockWorkIntents } from '$server/db/pg-schema/stock-work-intents';
import { isLiveBookingStatus } from '$lib/components/scheduling/booking-lifecycle';
import { registerJobHandler, RetryableJobError, type BgJob, type JobExecution } from './bg-runtime';
import { withOwnedJobScope } from './job-effects.service';
import { findEntryBySourceInTx, lockStockWrite, StockError } from './stock.service';
import { insertPlannedAccrualsInTx, releaseAccrualsInTx } from './stock-accruals.service';
import { liveSaleMarkInTx } from './pos/sale-appointments';
import { postTicketStockInTx } from './pos.service';
import {
  cancelAvailableStockWorkJobsTx,
  saleStockIsBackInTx,
  settleStockWorkInTx,
  stockWorkIdSchema,
  stockWorkPayloadSchema,
  stockWorkSwitchOnTx,
} from './stock-work-intents.service';

const identitySchema = z.object({
  source: z.enum(['booking', 'pos']),
  sourceId: stockWorkIdSchema,
  revision: stockWorkIdSchema,
});

/** One owned SQL unit: lease, stock gate, canonical row, current intent, effect and receipt. */
export async function advanceStockWork(job: BgJob, execution: JobExecution) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(job.cursor ?? 'null');
  } catch {
    parsed = null;
  }
  const identity = identitySchema.safeParse(parsed);
  if (!identity.success) return { done: true, error: 'invalid_stock_intent' };
  const { source, sourceId, revision } = identity.data;
  const ctx = {
    db: getCoreDb(),
    tenantId: job.tenantId,
    ...(job.userId ? { profileId: job.userId } : {}),
  };
  try {
    const result = await withOwnedJobScope(execution, ctx, async (tx, current) => {
      const guard = await lockStockWrite(tx, ctx);
      // Producers already own this same row before changing the intent. The
      // consumer takes it before the intent too, avoiding a head/row lock cycle.
      const [booking] =
        source === 'booking'
          ? await tx
              .select()
              .from(schedBookings)
              .where(and(eq(schedBookings.orgId, ctx.tenantId), eq(schedBookings.id, sourceId)))
              .for('update')
          : [];
      const [ticket] =
        source === 'pos'
          ? await tx
              .select()
              .from(posTickets)
              .where(and(eq(posTickets.orgId, ctx.tenantId), eq(posTickets.id, sourceId)))
              .for('update')
          : [];
      const [intent] = await tx
        .select()
        .from(stockWorkIntents)
        .where(
          and(
            eq(stockWorkIntents.orgId, ctx.tenantId),
            eq(stockWorkIntents.source, source),
            eq(stockWorkIntents.sourceId, sourceId),
          ),
        )
        .for('update');
      if (!intent || intent.revision !== revision || intent.jobId !== current.id)
        return { value: { done: true } };
      if (intent.state === 'superseded' && intent.error === 'module_disabled') {
        return { value: null };
      }
      if (intent.state !== 'pending') return { value: { done: true } };
      const payload = stockWorkPayloadSchema.safeParse(intent.payload);
      if (!payload.success || (source === 'pos') !== (payload.data.kind === 'pos_post')) {
        await settleStockWorkInTx(tx, ctx, source, sourceId, 'blocked', 'invalid_stock_intent');
        return { value: { done: true, error: 'invalid_stock_intent' } };
      }
      // No sale to post for: the work ends only when none of its stock is still out.
      if (source === 'pos' && (!ticket || ticket.status === 'void')) {
        const back = await saleStockIsBackInTx(tx, ctx, sourceId);
        const error = back ? null : 'void_stock_out';
        await settleStockWorkInTx(tx, ctx, source, sourceId, back ? 'settled' : 'blocked', error);
        return { value: { done: true, ...(error ? { error } : {}) } };
      }
      if (!(await stockWorkSwitchOnTx(tx, ctx.tenantId))) {
        if (payload.data.kind === 'booking_accrue') {
          await settleStockWorkInTx(tx, ctx, source, sourceId, 'superseded', 'module_disabled');
          return { value: null };
        }
        // A release is owed only while its booking stays released or deleted. A void or
        // missing sale already returned above.
        if (
          payload.data.kind === 'booking_release' &&
          booking &&
          isLiveBookingStatus(booking.status)
        ) {
          const code = 'stock_obligation_source_changed';
          await settleStockWorkInTx(tx, ctx, source, sourceId, 'blocked', code);
          return { value: { done: true, error: code } };
        }
      }
      let warning: string | null = null;
      if (payload.data.kind === 'booking_release') {
        await releaseAccrualsInTx(tx, ctx, 'booking', sourceId);
      } else if (payload.data.kind === 'pos_post') {
        const result = await postTicketStockInTx(tx, ctx, guard, sourceId, {
          id: payload.data.actorId,
          name: null,
        });
        warning = result.stockWarning?.code ?? null;
      } else {
        const basis = payload.data;
        if (
          booking &&
          isLiveBookingStatus(booking.status) &&
          booking.productId === basis.productId &&
          booking.eventTypeId === basis.eventTypeId
        ) {
          if (await liveSaleMarkInTx(tx, ctx.tenantId, sourceId)) {
            await releaseAccrualsInTx(tx, ctx, 'booking', sourceId);
          } else if (basis.resolutionFailed) {
            warning = 'recipe_resolution_failed';
          } else if (
            basis.rows.some(
              (row) =>
                row.orgId !== ctx.tenantId ||
                row.sourceId !== sourceId ||
                row.finProductId !== basis.productId,
            )
          ) {
            warning = 'invalid_stock_intent';
          } else {
            const existing = await tx
              .select({ id: stkAccruals.id })
              .from(stkAccruals)
              .where(
                and(
                  eq(stkAccruals.orgId, ctx.tenantId),
                  eq(stkAccruals.source, 'booking'),
                  eq(stkAccruals.sourceId, sourceId),
                ),
              )
              .limit(1);
            // A later authorized adjustment, settled row, draft or submitted
            // issue takes precedence over delayed creation bookkeeping.
            const entry = await findEntryBySourceInTx(tx, ctx, 'booking', sourceId);
            if (!existing.length && !entry && basis.rows.length)
              await insertPlannedAccrualsInTx(tx, basis.rows);
          }
        }
      }
      await settleStockWorkInTx(
        tx,
        ctx,
        source,
        sourceId,
        warning ? 'blocked' : 'settled',
        warning,
      );
      return { value: { done: true, ...(warning ? { error: warning } : {}) } };
    });
    if (result) return result;
    await execution.withOwnership((tx, current) =>
      cancelAvailableStockWorkJobsTx(tx, ctx.tenantId, [current.id]),
    );
    return { done: true };
  } catch (error) {
    if (execution.signal.aborted) throw error;
    if (error instanceof StockError) {
      // A domain refusal needs explicit operator action, never automatic posting.
      await withOwnedJobScope(execution, ctx, async (tx) => {
        const [intent] = await tx
          .select()
          .from(stockWorkIntents)
          .where(
            and(
              eq(stockWorkIntents.orgId, ctx.tenantId),
              eq(stockWorkIntents.source, source),
              eq(stockWorkIntents.sourceId, sourceId),
              eq(stockWorkIntents.revision, revision),
            ),
          )
          .for('update');
        if (intent?.jobId === execution.jobId && intent.state === 'pending')
          await settleStockWorkInTx(tx, ctx, source, sourceId, 'blocked', error.code);
        return { value: undefined };
      });
      return { done: true, error: error.code };
    }
    // Database-only work: preserve its last committed checkpoint and let the
    // existing lease-expiry path retry, without a user replay or a hot loop.
    throw new RetryableJobError();
  }
}

registerJobHandler({ type: 'booking_stock', advance: advanceStockWork });
