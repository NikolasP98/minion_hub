import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { ORG } from './bp-import';

/** Re-read a locked witness inside the caller's cutover transaction. */
export async function allocationTargetWitness(tx: postgres.TransactionSql, snapshot: string) {
  // Match the stage lock order, including optional plan rows. Locking via an
  // outer join would omit the instalment child or reject the PostgreSQL query.
  await tx`select p.id from public.pos_payments p where p.org_id=${ORG} and exists(
    select from public.clinic_payment_allocations a where a.org_id=${ORG} and a.snapshot_id=${snapshot} and a.payment_id=p.id)
    order by p.id for share`;
  await tx`select t.id from public.pos_tickets t where t.org_id=${ORG} and exists(
    select from public.clinic_payment_allocations a join public.pos_payments p on p.org_id=a.org_id::text and p.id=a.payment_id
    where a.org_id=${ORG} and a.snapshot_id=${snapshot} and p.ticket_id=t.id) order by t.id for share`;
  await tx`select l.id from public.pos_ticket_lines l where l.org_id=${ORG} and exists(
    select from clinic_cutover.allocation_witness_lines w where w.org_id=${ORG} and w.snapshot_id=${snapshot} and w.target_line_id=l.id)
    order by l.id for share`;
  await tx`select p.id from public.pos_payment_plans p where p.org_id=${ORG} and exists(
    select from public.clinic_payment_allocations a where a.org_id=${ORG} and a.snapshot_id=${snapshot} and a.plan_id=p.id)
    order by p.id for share`;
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
    join clinic_cutover.allocation_witness_lines w on w.org_id=a.org_id and w.snapshot_id=a.snapshot_id and w.source_key=a.source_key
    join public.pos_payments p on p.org_id=a.org_id::text and a.payment_id=p.id and p.metadata->'import'->>'id'=w.source_payment and p.metadata->'import'->>'source'='bp'
    join public.pos_tickets t on t.org_id=p.org_id and t.id=p.ticket_id
      and t.metadata->'import'->>'source'='bp' and t.metadata->'import'->>'venta'=a.source_sale
    join public.pos_ticket_lines l on l.org_id=t.org_id and l.ticket_id=t.id and l.id=w.target_line_id
    left join public.pos_payment_plans plan on plan.org_id=t.org_id and plan.id=a.plan_id
    where a.org_id=${ORG} and a.snapshot_id=${snapshot} and ((a.ticket_line_id=l.id and a.plan_id is null)
        or (a.ticket_line_id is null and plan.id=l.plan_id and l.total=p.amount and t.total=p.amount))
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
      const [coverage] = await tx<{ blocked: boolean; confirmed: number }[]>`
        with archived as (
          select coalesce(jsonb_agg(jsonb_build_object('source_key',source_key,'payload',payload::text)),'[]') records
          from clinic_cutover.records where org_id=${ORG} and snapshot_id=${command.snapshot} and source_table='public.pago'
        ), projected as (
          select coalesce(jsonb_agg(jsonb_build_object('source_payment',w.source_payment,'sale',a.source_sale,'amount',a.amount)),'[]') stream
          from public.clinic_payment_allocations a join clinic_cutover.allocation_witness_lines w
            on w.org_id=a.org_id and w.snapshot_id=a.snapshot_id and w.source_key=a.source_key
          where a.org_id=${ORG} and a.snapshot_id=${command.snapshot}
        )
        select count(*)::int confirmed,coalesce(bool_or(disposition not in ('covered','zero')),false) blocked
        from archived,projected,clinic_cutover.payment_coverage(archived.records,projected.stream)`;
      if (!coverage?.confirmed || coverage.blocked)
        throw new Error('confirmed source payment coverage incomplete');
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
