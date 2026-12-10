import { and, eq, isNull, sql } from 'drizzle-orm';
import type { CoreTx } from '$server/db/with-org-core';
import { posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import { instantDateKey } from '$lib/time/zoned';
import { stockCheckpointTimeZone } from '../stock-checkpoints';
import { sameClientInTx, type SaleClient } from './sale-appointments';

/**
 * The paid service lines that no appointment owns yet but that the visit's
 * client paid on the visit's local day (spec 149). It is a topology signal,
 * never a name comparison: one match is the visit's probable charge, whatever
 * service it names. The booking hint, the correction plan and the plain
 * editor all read this same list.
 */
export async function unlinkedServiceChargesInTx(
  tx: CoreTx,
  org: string,
  client: SaleClient,
  startTime: Date,
) {
  if (!client.partyId && !client.crmContactId) return [];
  const possible = await tx
    .select({ line: posTicketLines, ticket: posTickets })
    .from(posTicketLines)
    .innerJoin(
      posTickets,
      and(eq(posTickets.id, posTicketLines.ticketId), eq(posTickets.orgId, org)),
    )
    .where(
      and(
        eq(posTicketLines.orgId, org),
        eq(posTickets.status, 'submitted'),
        eq(posTicketLines.kind, 'service'),
        isNull(posTicketLines.bookingId),
        isNull(posTicketLines.planId),
        isNull(posTicketLines.redemptionId),
        sql`abs(extract(epoch from (${posTickets.submittedAt} - ${startTime.toISOString()}::timestamptz))) <= 86400`,
      ),
    )
    .orderBy(posTicketLines.id);
  const zone = possible.length ? await stockCheckpointTimeZone(tx, org) : '';
  const matches = [];
  for (const row of possible)
    if (
      row.line.finProductId &&
      instantDateKey(startTime, zone) === instantDateKey(row.ticket.submittedAt, zone) &&
      (await sameClientInTx(tx, org, client, row.ticket))
    )
      matches.push(row);
  return matches;
}
