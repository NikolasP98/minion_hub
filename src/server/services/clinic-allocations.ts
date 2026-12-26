import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';

export type ClinicAllocation = {
  id: string;
  sourceLine: string;
  lineLabel: string | null;
  paymentMethod: string;
  amount: string;
  installment: boolean;
  planTitle: string | null;
  recordedAt: string;
};

/** Called only after the POS dataset authorizes the ticket load. RLS selects only
 * the published snapshot, while the joins recheck ownership of every displayed row. */
export function listClinicAllocations(ctx: CoreCtx, ticketId: string) {
  return withOrgCore(ctx, (tx) =>
    tx.execute<ClinicAllocation>(sql`
    select a.source_key id, a.source_line "sourceLine", l.description "lineLabel",
      p.method "paymentMethod", a.amount::text, a.plan_id is not null installment,
      plan.title "planTitle",
      a.recorded_at::text "recordedAt"
    from public.clinic_payment_allocations a
    join public.pos_payments p on p.id=a.payment_id and p.org_id=a.org_id::text
    left join public.pos_ticket_lines l on l.id=a.ticket_line_id and l.org_id=p.org_id and l.ticket_id=p.ticket_id
    left join public.pos_payment_plans plan on plan.id=a.plan_id and plan.org_id=p.org_id
    where a.org_id=${ctx.tenantId}::uuid and p.ticket_id=${ticketId}::uuid
    order by a.recorded_at,a.source_key
  `),
  );
}
