import { error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';

const today = sql`(now() at time zone 'America/Lima')::date`;
type ReceptionScope = CoreCtx & { ownerOnly: boolean; maySearchDocument?: boolean };

async function withReception<T>(ctx: ReceptionScope, work: (tx: CoreTx) => Promise<T>) {
  if (!ctx.profileId) throw error(404, 'Not found');
  return withOrgCore(ctx, async (tx) => {
    const [access] = await tx.execute(sql`select 1 from public.clinic_reception_staff
      where org_id=${ctx.tenantId}::uuid and profile_id=${ctx.profileId}::uuid`);
    if (!access) throw error(404, 'Not found');
    return work(tx);
  });
}

export function loadReception(
  ctx: ReceptionScope,
  query: string,
  mode: 'name' | 'document' = 'name',
) {
  return withReception(ctx, async (tx) => {
    if (mode === 'document' && !ctx.maySearchDocument) throw error(404, 'Not found');
    const arrivals = await tx.execute<{
      id: string;
      name: string | null;
      status: 'waiting' | 'attended' | 'withdrawn';
      arrivedAt: string;
    }>(sql`select a.id,c.display_name name,a.status,a.arrived_at::text "arrivedAt"
      from public.clinic_arrivals a join public.crm_contacts c on c.id=a.contact_id and c.org_id=a.org_id::text
      where a.org_id=${ctx.tenantId}::uuid and a.clinic_day=${today} and c.deleted_at is null
        and (not ${ctx.ownerOnly} or c.owner_id=${ctx.profileId}::uuid)
      order by a.arrived_at,a.id limit 250`);
    const contacts =
      query.length < 2
        ? []
        : await tx.execute<{ id: string; name: string | null }>(sql`
      select c.id,c.display_name name from public.crm_contacts c
      where c.org_id=${ctx.tenantId} and c.deleted_at is null and (not ${ctx.ownerOnly} or c.owner_id=${ctx.profileId}::uuid)
        and ${
          mode === 'document'
            ? sql`exists(select 1 from public.parties p where p.id=c.party_id and p.org_id=c.org_id
              and upper(trim(p.doc_number))=upper(${query}))`
            : sql`strpos(lower(c.display_name),lower(${query})) > 0`
        }
      order by c.display_name,c.id limit 15
    `);
    return { arrivals: Array.from(arrivals), contacts: Array.from(contacts) };
  });
}

export function registerArrival(ctx: ReceptionScope, id: string, contactId: string) {
  return withReception(ctx, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${ctx.tenantId + ':arrival:' + id},0))`,
    );
    const [previous] = await tx.execute<{ matches: boolean }>(sql`select
      actor=${ctx.profileId}::uuid and contact_id=${contactId}::uuid and operation='arrive' matches
      from public.clinic_arrival_requests where org_id=${ctx.tenantId}::uuid and request_id=${id}::uuid`);
    if (previous) return previous.matches;
    await tx.execute(sql`insert into public.clinic_arrivals(org_id,id,contact_id,clinic_day,arrived_by)
      select ${ctx.tenantId}::uuid,${id}::uuid,c.id,${today},${ctx.profileId}::uuid
      from public.crm_contacts c where c.org_id=${ctx.tenantId} and c.id=${contactId}::uuid and c.deleted_at is null
        and (not ${ctx.ownerOnly} or c.owner_id=${ctx.profileId}::uuid)
      on conflict do nothing`);
    const [arrived] = await tx.execute<{ id: string }>(sql`select a.id from public.clinic_arrivals a
      join public.crm_contacts c on c.id=a.contact_id and c.org_id=a.org_id::text
      where a.org_id=${ctx.tenantId}::uuid and a.contact_id=${contactId}::uuid and c.deleted_at is null
        and (not ${ctx.ownerOnly} or c.owner_id=${ctx.profileId}::uuid)
        and (a.id=${id}::uuid or (a.clinic_day=${today} and a.status='waiting'))
      order by (a.id=${id}::uuid) desc limit 1`);
    if (!arrived) return false;
    await tx.execute(sql`insert into public.clinic_arrival_requests(org_id,request_id,arrival_id,actor,contact_id,operation)
      values (${ctx.tenantId}::uuid,${id}::uuid,${arrived.id}::uuid,${ctx.profileId}::uuid,${contactId}::uuid,'arrive')`);
    return true;
  });
}

export function closeArrival(ctx: ReceptionScope, id: string, status: 'attended' | 'withdrawn') {
  return withReception(ctx, async (tx) => {
    await tx.execute(sql`update public.clinic_arrivals a set status=${status},closed_at=now(),closed_by=${ctx.profileId}::uuid
      where a.org_id=${ctx.tenantId}::uuid and a.id=${id}::uuid and a.clinic_day=${today} and a.status='waiting'
        and exists (select from public.crm_contacts c where c.id=a.contact_id and c.org_id=a.org_id::text and c.deleted_at is null
          and (not ${ctx.ownerOnly} or c.owner_id=${ctx.profileId}::uuid))`);
    const [closed] = await tx.execute(sql`select 1 from public.clinic_arrivals a
      join public.crm_contacts c on c.id=a.contact_id and c.org_id=a.org_id::text
      where a.org_id=${ctx.tenantId}::uuid and a.id=${id}::uuid and a.status=${status} and c.deleted_at is null
        and (not ${ctx.ownerOnly} or c.owner_id=${ctx.profileId}::uuid)`);
    return Boolean(closed);
  });
}
