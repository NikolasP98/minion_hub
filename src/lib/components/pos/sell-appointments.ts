/**
 * The cart side of meta spec 133: a sale line charges the appointment the
 * client already has, instead of becoming a second appointment later.
 *
 * Pure, so the page, the cart and their tests share one rule.
 */
import type { CartLine, SellCartSellable } from './SellCart.svelte';

/** An uncharged appointment of the client (`GET /api/pos/accounts/:key` → `appointments`). */
export interface CartAppointment {
  bookingId: string;
  productId: string | null;
  startTime: string;
  status: string;
}

/**
 * Bill one package session on the cart (FR-001).
 *
 * The line that already charges an appointment for this service becomes the
 * session: price 0, appointment kept. A session drawn at booking time goes on
 * the line of THAT booking. With no such line, the session is a new line, as
 * before (a walk-in session performed on the spot).
 */
export function billSessionOnCart(
  lines: CartLine[],
  sellable: SellCartSellable,
  redemption: { id: string; bookingId: string | null },
): CartLine[] {
  const i = lines.findIndex(
    (l) =>
      l.sellable.productId === sellable.productId &&
      Boolean(l.bookingId) &&
      !l.redemptionId &&
      !l.planId &&
      (!redemption.bookingId || l.bookingId === redemption.bookingId),
  );
  if (i >= 0)
    return lines.map((l, idx) =>
      idx === i ? { ...l, unitPrice: 0, discount: 0, redemptionId: redemption.id } : l,
    );
  return [
    {
      sellable,
      qty: 1,
      unitPrice: 0,
      discount: 0,
      bookingId: redemption.bookingId,
      redemptionId: redemption.id,
    },
    ...lines,
  ];
}

/**
 * The appointments a cart line may charge (FR-002/FR-003), closest to `now`
 * first: same service, not already taken by another line of this cart. The
 * server already dropped cancelled, no-show and already-charged ones.
 */
export function appointmentChoicesFor(
  line: CartLine,
  appointments: readonly CartAppointment[],
  lines: readonly CartLine[],
  now: Date = new Date(),
): CartAppointment[] {
  if (line.sellable.kind === 'product' || line.bookingId || line.planId) return [];
  const taken = new Set(lines.flatMap((l) => (l.bookingId ? [l.bookingId] : [])));
  const t = now.getTime();
  return appointments
    .filter((a) => a.productId === line.sellable.productId && !taken.has(a.bookingId))
    .sort(
      (a, b) =>
        Math.abs(new Date(a.startTime).getTime() - t) -
        Math.abs(new Date(b.startTime).getTime() - t),
    );
}
