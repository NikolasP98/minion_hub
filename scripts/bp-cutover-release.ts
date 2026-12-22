import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { ORG } from './bp-import';

/** Re-read a locked witness inside the caller's cutover transaction. */
export async function allocationTargetWitness(tx: postgres.TransactionSql, snapshot: string) {
  const rows = await tx<
    {
      source_key: string;
      amount: string;
      payment: string;
      ticket: string;
      line: string | null;
      plan: string | null;
    }[]
  >`
    select a.source_key,a.amount::text,to_jsonb(p)::text payment,to_jsonb(t)::text ticket,
      to_jsonb(l)::text line,to_jsonb(plan)::text plan
    from public.clinic_payment_allocations a
    join public.pos_payments p on p.org_id=a.org_id::text and a.payment_id=p.id
    join public.pos_tickets t on t.org_id=p.org_id and t.id=p.ticket_id
      and t.metadata->'import'->>'source'='bp' and t.metadata->'import'->>'venta'=a.source_sale
    left join public.pos_ticket_lines l on l.org_id=t.org_id and l.ticket_id=t.id and l.id=a.ticket_line_id
    left join public.pos_payment_plans plan on plan.org_id=t.org_id and plan.id=a.plan_id
    where a.org_id=${ORG} and a.snapshot_id=${snapshot} and (l.id is not null or plan.id is not null)
      and p.amount=(select sum(part.amount) from public.clinic_payment_allocations part
        where part.org_id=a.org_id and part.snapshot_id=a.snapshot_id and part.payment_id=a.payment_id)
    order by a.source_key for share of p,t`;
  return {
    rows: rows.length,
    digest: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
  };
}

export async function changeClinicAllocationRelease(
  db: ReturnType<typeof postgres>,
  command: {
    requestId: string;
    action: 'publish' | 'withdraw';
    snapshot: string;
    projectionDigest: string;
  },
) {
  return db.begin('isolation level serializable read write', async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${'clinic-cutover:' + ORG},0))`;
    const [prior] = await tx<{ snapshot_id: string; action: string; projection_digest: string }[]>`
      select snapshot_id,action,projection_digest from clinic_cutover.release_events
      where org_id=${ORG} and request_id=${command.requestId}`;
    if (prior) {
      if (
        prior.snapshot_id !== command.snapshot ||
        prior.action !== command.action ||
        prior.projection_digest !== command.projectionDigest
      )
        throw new Error('release request conflict');
      return { replayed: true, action: command.action };
    }
    const [receipt] = await tx<{ projected_rows: number; target_digest: string }[]>`
      select projected_rows,target_digest from clinic_cutover.projection_receipts
      where org_id=${ORG} and snapshot_id=${command.snapshot} and projection_digest=${command.projectionDigest}`;
    if (!receipt?.projected_rows) throw new Error('verified projection receipt required');
    if (command.action === 'publish') {
      const [latest] = await tx<{ id: string }[]>`
        select id from clinic_cutover.snapshots where org_id=${ORG} order by source_cutoff desc limit 1`;
      if (latest?.id !== command.snapshot) throw new Error('latest snapshot must qualify');
      const witness = await allocationTargetWitness(tx, command.snapshot);
      if (witness.rows !== receipt.projected_rows || witness.digest !== receipt.target_digest)
        throw new Error('destination changed after projection');
      const change =
        await tx`insert into public.clinic_allocation_releases values (${ORG},${command.snapshot})
        on conflict do nothing returning snapshot_id`;
      if (!change.length) throw new Error('withdraw the active release separately');
    } else {
      const change = await tx`delete from public.clinic_allocation_releases where org_id=${ORG}
        and snapshot_id=${command.snapshot} returning snapshot_id`;
      if (!change.length) throw new Error('the expected release is not active');
    }
    await tx`insert into clinic_cutover.release_events(org_id,request_id,snapshot_id,action,projection_digest)
      values(${ORG},${command.requestId},${command.snapshot},${command.action},${command.projectionDigest})`;
    return { replayed: false, action: command.action };
  });
}
