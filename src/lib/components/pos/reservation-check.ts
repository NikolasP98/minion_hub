/** An earlier paid reservation of the client that is still unused. */
export interface UnusedReservation {
  amount: number;
  currency: string;
  paidAt: string;
  /** Null while the reservation has no appointment. */
  visitAt: string | null;
}

interface ReservationCart {
  partyId: string | null;
  lines: ReadonlyArray<{
    sellable: { kind: string; productId: string };
    planId?: string | null;
    redemptionId?: string | null;
  }>;
  exceptTicketId?: string | null;
}

/** Past this the sale goes on without the warning. */
const CHECK_TIMEOUT_MS = 2500;

/**
 * Ask the server whether this client already holds a paid, unused reservation
 * of the same service. It never throws and never waits long: a check that fails
 * must not stop a sale.
 */
export async function checkUnusedReservation(
  cart: ReservationCart,
  fetcher: typeof fetch = fetch,
): Promise<UnusedReservation | null> {
  const productIds = [
    ...new Set(
      cart.lines
        .filter((l) => l.sellable.kind === 'service' && !l.planId && !l.redemptionId)
        .map((l) => l.sellable.productId),
    ),
  ];
  if (!cart.partyId || !productIds.length) return null;
  const query = new URLSearchParams({ partyId: cart.partyId });
  for (const id of productIds) query.append('productId', id);
  if (cart.exceptTicketId) query.set('exceptTicketId', cart.exceptTicketId);
  try {
    const res = await fetcher(`/api/pos/reservations?${query}`, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return ((await res.json()) as { reservation: UnusedReservation | null }).reservation;
  } catch {
    return null;
  }
}
