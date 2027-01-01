import { and, eq, inArray, sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { CoreTx } from '$server/db/with-org-core';
import { finProducts } from '$server/db/pg-finance-schema';
import { schedBookings, schedEventTypes } from '$server/db/pg-scheduling-schema';
import { appModules } from '$server/db/pg-modules-schema';
import { isLiveBookingStatus } from '$lib/components/scheduling/booking-lifecycle';
import { sameCheckoutServiceBasis } from '$lib/components/pos/booking-service-price';
import type { TicketLineInput } from '../pos.service';
import { recordAuditInTx } from '../activity.service';
import { replaceOpenBookingReservationInTx } from '../stock-accruals.service';
import { StockError, findEntryBySourceInTx, type StockWriteGuard } from '../stock.service';
import { planBookingCorrectionStockInTx } from '../booking-service-correction-stock';
import { BookingCorrectionError } from '../booking-service-correction.logic';
import { CorrectionError } from '../stock-corrections.logic';
import { resolveFreshOperatorCapabilitiesForWriteInTransaction } from '../rbac.service';
import { recordLockFor } from '../record-locks.service';
import { isTicketPeriodLocked } from './period-locks';
import { PosError } from './errors';
import {
  issuedAtSaleOf,
  issuedTwiceOf,
  sameClientInTx,
  type SaleClient,
} from './sale-appointments';
import type { Actor } from './actor';

const refuse = (code: string, message = code): never => {
  throw new PosError(message, code);
};

/** Called after spec 133's booking row admission, before the first POS money
 * write. Leaving the cart, refusing the sale, or rolling the sale back does
 * not change the appointment. No route accepts checkout price changes here. */
export async function applyCheckoutBookingServiceChangesInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  lines: readonly TicketLineInput[],
  client: SaleClient,
  actor: Actor,
) {
  const changes = lines.filter((line) => line.bookingServiceChange);
  if (!changes.length) return;
  const profile = ctx.profileId;
  if (!profile || actor.id !== profile) return refuse('booking_service_not_allowed');
  const org = ctx.tenantId;
  const authority = await resolveFreshOperatorCapabilitiesForWriteInTransaction(tx, org, profile);
  if (
    !authority.capabilities.can('pos', 'create') ||
    !authority.capabilities.can('scheduling', 'edit')
  )
    return refuse('booking_service_not_allowed');
  const modules = await tx
    .select({ id: appModules.moduleId })
    .from(appModules)
    .where(
      and(
        eq(appModules.orgId, org),
        eq(appModules.enabled, false),
        inArray(appModules.moduleId, ['pos', 'scheduling', 'stock']),
      ),
    );
  if (modules.length) return refuse('booking_service_not_allowed');
  const now = new Date();
  if (await isTicketPeriodLocked(tx, org, now)) return refuse('period_locked');
  for (const line of changes) {
    const fromProductId = line.bookingServiceChange?.fromProductId;
    const toProductId = line.finProductId;
    const bookingId = line.bookingId;
    if (
      !fromProductId ||
      !toProductId ||
      !bookingId ||
      fromProductId === toProductId ||
      line.kind !== 'service' ||
      line.qty !== 1 ||
      line.planId ||
      line.redemptionId ||
      lines.filter((other) => other.bookingId === bookingId && other.kind === 'service').length !==
        1
    )
      return refuse('booking_service_not_allowed');
    const [booking] = await tx
      .select()
      .from(schedBookings)
      .where(and(eq(schedBookings.orgId, org), eq(schedBookings.id, bookingId)))
      .for('update');
    if (
      !booking ||
      booking.productId !== fromProductId ||
      !isLiveBookingStatus(booking.status) ||
      booking.packageGrantId ||
      booking.paymentPlanId ||
      booking.invoiceId ||
      issuedAtSaleOf(booking.metadata) ||
      issuedTwiceOf(booking.metadata) ||
      !(await sameClientInTx(tx, org, booking, client)) ||
      (await findEntryBySourceInTx(tx, ctx, 'booking', booking.id))
    )
      return refuse('booking_service_not_allowed');
    if (await isTicketPeriodLocked(tx, org, booking.startTime)) return refuse('period_locked');
    const lock = await recordLockFor(
      tx,
      org,
      { type: 'sched_booking', id: booking.id, postedAt: booking.startTime },
      { now },
    ).catch((error: unknown) => {
      if (error instanceof CorrectionError) return refuse('booking_service_not_allowed');
      throw error;
    });
    if (lock.rules.length) return refuse('booking_service_not_allowed');
    const productRows = await tx
      .select({ id: finProducts.id, price: finProducts.unitPrice })
      .from(finProducts)
      .where(
        and(
          eq(finProducts.orgId, org),
          eq(finProducts.active, true),
          eq(finProducts.kind, 'service'),
          inArray(finProducts.id, [fromProductId, toProductId]),
        ),
      )
      .orderBy(finProducts.id)
      .for('share');
    const price = (id: string) => productRows.find((row) => row.id === id)?.price ?? null;
    if (!sameCheckoutServiceBasis(price(fromProductId), price(toProductId), line.unitPrice))
      return refuse(
        'price_change_not_allowed',
        'No se puede cambiar el precio acordado desde la cita.',
      );
    const eventTypes = await tx
      .select({ id: schedEventTypes.id, title: schedEventTypes.title })
      .from(schedEventTypes)
      .where(
        and(
          eq(schedEventTypes.orgId, org),
          eq(schedEventTypes.productId, toProductId),
          eq(schedEventTypes.active, true),
        ),
      )
      .limit(2)
      .for('share');
    const eventType = eventTypes.length === 1 ? eventTypes[0] : undefined;
    if (!eventType) return refuse('booking_service_not_allowed');
    try {
      const plan = await planBookingCorrectionStockInTx(tx, ctx, {
        mode: 'in_place',
        original: booking,
        replacement: null,
        target: { productId: toProductId, title: eventType.title },
        now,
      });
      await replaceOpenBookingReservationInTx(tx, ctx, guard, bookingId, plan.reservation);
    } catch (error) {
      if (error instanceof BookingCorrectionError || error instanceof StockError)
        return refuse('booking_service_not_allowed');
      throw error;
    }
    await tx
      .update(schedBookings)
      .set({
        eventTypeId: eventType.id,
        productId: toProductId,
        title: eventType.title,
        updatedAt: sql`greatest(now(), ${schedBookings.updatedAt} + interval '1 millisecond')`,
      })
      .where(and(eq(schedBookings.orgId, org), eq(schedBookings.id, bookingId)));
    await recordAuditInTx(tx, ctx, {
      refType: 'sched_booking',
      refId: bookingId,
      op: 'update',
      actor,
      changes: [
        {
          field: 'productId',
          label: 'Cambio de servicio en caja',
          old: fromProductId,
          new: toProductId,
        },
      ],
    });
  }
}
