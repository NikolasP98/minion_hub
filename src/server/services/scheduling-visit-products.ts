/**
 * Where a visit keeps its planned products, and which sale already charged them.
 * Schema only, so Till can ask the Agenda without knowing how a visit is built.
 */
import { and, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import type { CoreTx } from '$server/db/with-org-core';
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { schedBookingProducts } from '$server/db/pg-scheduling-schema';
import { isUniqueViolation } from './pos/db-errors';

/** Two services of one visit each plan the same product, so the lines cannot
 *  share a booking. `_handlers.ts` maps this to 409 `duplicate_product`. */
export class DuplicateVisitProductError extends Error {
  constructor() {
    super('the same product is planned on two services of this visit');
    this.name = 'DuplicateVisitProductError';
  }
}

/** The rows planning one of `productIds` on the visit `bookingId` belongs to. The booking a sale
 *  charged need not hold them any more: they follow the visit's first service. */
export async function plannedProductRowsInTx(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  productIds: string[],
): Promise<{ id: string; bookingId: string; productId: string; qty: string }[]> {
  return tx
    .select({
      id: schedBookingProducts.id,
      bookingId: schedBookingProducts.bookingId,
      productId: schedBookingProducts.productId,
      qty: schedBookingProducts.qty,
    })
    .from(schedBookingProducts)
    .where(
      and(
        eq(schedBookingProducts.orgId, orgId),
        sql`(${schedBookingProducts.bookingId} = ${bookingId} or ${schedBookingProducts.bookingId} in (
          select member.id from sched_bookings charged join sched_bookings member
            on member.org_id = charged.org_id
            and member.resource_id = charged.resource_id
            and member.metadata ->> 'groupId' = charged.metadata ->> 'groupId'
          where charged.org_id = ${orgId} and charged.id = ${bookingId}))`,
        inArray(schedBookingProducts.productId, productIds),
      ),
    );
}

/**
 * Product → the booking of the event whose live sale charged the row `holderId` keeps. A sale
 * line names the booking that led the visit when it was charged. One that names a service with
 * a row of its own for that product charged that row, not this one.
 */
export async function productPayersInTx(
  tx: CoreTx,
  orgId: string,
  holderId: string,
  eventIds: string[],
): Promise<Map<string, string>> {
  const charged = await tx
    .select({ productId: posTicketLines.finProductId, bookingId: posTicketLines.bookingId })
    .from(posTicketLines)
    .innerJoin(posTickets, eq(posTickets.id, posTicketLines.ticketId))
    .where(
      and(
        eq(posTicketLines.orgId, orgId),
        inArray(posTicketLines.bookingId, eventIds),
        // A voided ticket un-charges its lines — same rule `visitForBooking`
        // applies to service lines.
        notInArray(sql<string>`${posTickets.status}`, ['void', 'voided']),
      ),
    );
  const others =
    charged.length && eventIds.length > 1
      ? await tx
          .select({
            productId: schedBookingProducts.productId,
            bookingId: schedBookingProducts.bookingId,
          })
          .from(schedBookingProducts)
          .where(
            and(
              eq(schedBookingProducts.orgId, orgId),
              inArray(schedBookingProducts.bookingId, eventIds),
              ne(schedBookingProducts.bookingId, holderId),
            ),
          )
      : [];
  const payers = new Map<string, string>();
  for (const { productId, bookingId } of charged)
    if (
      productId &&
      bookingId &&
      payers.get(productId) !== holderId &&
      !others.some((o) => o.bookingId === bookingId && o.productId === productId)
    )
      payers.set(productId, bookingId);
  return payers;
}

/**
 * Give every planned product `fromId` holds to the booking `homeOf` names. `homeOf` gets the
 * booking whose sale paid for the product, if any. Two quantities of one product are never
 * merged or dropped: that refuses the whole change.
 */
export async function moveVisitProductsInTx(
  tx: CoreTx,
  orgId: string,
  fromId: string,
  eventIds: string[],
  homeOf: (payer: string | undefined) => string,
): Promise<void> {
  const held = await tx
    .select({ id: schedBookingProducts.id, productId: schedBookingProducts.productId })
    .from(schedBookingProducts)
    .where(and(eq(schedBookingProducts.orgId, orgId), eq(schedBookingProducts.bookingId, fromId)));
  if (!held.length) return;
  const payers = await productPayersInTx(tx, orgId, fromId, eventIds);
  try {
    for (const { id, productId } of held) {
      const bookingId = homeOf(payers.get(productId));
      if (bookingId === fromId) continue;
      await tx
        .update(schedBookingProducts)
        .set({ bookingId, updatedAt: new Date() })
        .where(and(eq(schedBookingProducts.orgId, orgId), eq(schedBookingProducts.id, id)));
    }
  } catch (e) {
    if (isUniqueViolation(e)) throw new DuplicateVisitProductError();
    throw e;
  }
}
