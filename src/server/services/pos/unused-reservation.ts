/**
 * The till's second-reservation warning: the client already paid for the same
 * reservation and has not used it. It only informs. The sale never waits on it.
 *
 * What counts as a reservation is the org's own deposit rule
 * (`crm_settings.value.deposit`), not a hardcoded name.
 */
import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import type { UnusedReservation } from '$lib/components/pos/reservation-check';
import { depositMatchSql, type DepositRule } from '../crm-deposit-rule';
import { resolveDepositRule } from '../crm-settings.service';
import { CHOICE_WINDOW_DAYS, UNCHARGEABLE_STATUSES } from './sale-appointments';

export interface UnusedReservationQuery {
  partyId: string;
  /** Services on the cart, without instalments and package sessions. */
  productIds: string[];
  /** A charge whose reply was lost may already be this very sale. */
  exceptTicketId?: string | null;
}

export async function findUnusedReservation(
  ctx: CoreCtx,
  query: UnusedReservationQuery,
): Promise<UnusedReservation | null> {
  const rule = await resolveDepositRule(ctx);
  return withOrgCore(ctx, (tx) => findUnusedReservationInTx(tx, ctx.tenantId, query, rule));
}

export async function findUnusedReservationInTx(
  tx: CoreTx,
  orgId: string,
  { partyId, productIds, exceptTicketId }: UnusedReservationQuery,
  rule: DepositRule,
): Promise<UnusedReservation | null> {
  if (!productIds.length) return null;
  const list = (values: readonly string[]) =>
    sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    );
  const rows = (await tx.execute(sql`
    select l.total::text as amount, t.currency, t.submitted_at as "paidAt", b.start_time as "visitAt"
    from pos_ticket_lines l
    join pos_tickets t on t.id = l.ticket_id and t.org_id = l.org_id
    join fin_products p on p.id = l.fin_product_id and p.org_id = l.org_id
    left join sched_bookings b on b.id = l.booking_id and b.org_id = l.org_id
    where l.org_id = ${orgId}
      and l.fin_product_id in (${list(productIds)})
      and l.kind = 'service' and l.plan_id is null and l.redemption_id is null and l.total > 0
      and ${depositMatchSql('p.name', rule)}
      -- A service made of other sellables is a package, not a reservation.
      and not exists (select 1 from fin_product_components c
        where c.org_id = l.org_id and c.bundle_product_id = p.id)
      and t.status = 'submitted'
      and (${exceptTicketId ?? null}::uuid is null or t.id <> ${exceptTicketId ?? null}::uuid)
      and (t.party_id = ${partyId} or (t.party_id is null and t.crm_contact_id in
        (select id from crm_contacts where org_id = ${orgId} and party_id = ${partyId})))
      and (select sum(amount) from pos_payments where org_id = ${orgId} and ticket_id = t.id) > 0
      -- Sold without an appointment yet: unused, but only a recent one is worth a warning.
      and (b.status not in ('completed', ${list(UNCHARGEABLE_STATUSES)})
        or (l.booking_id is null
          and t.submitted_at > now() - make_interval(days => ${CHOICE_WINDOW_DAYS})))
    order by t.submitted_at desc
    limit 1`)) as unknown as Array<{
    amount: string;
    currency: string;
    paidAt: string | Date;
    visitAt: string | Date | null;
  }>;
  const hit = rows[0];
  return hit
    ? {
        amount: Number(hit.amount),
        currency: hit.currency,
        paidAt: new Date(hit.paidAt).toISOString(),
        visitAt: hit.visitAt ? new Date(hit.visitAt).toISOString() : null,
      }
    : null;
}
