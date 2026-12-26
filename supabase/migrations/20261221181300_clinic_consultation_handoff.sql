create table clinic_cutover.consultation_arrivals (
  org_id uuid not null,
  arrival_id uuid not null,
  case_id uuid not null,
  clinician uuid not null,
  primary key (org_id,case_id),
  unique (org_id,arrival_id),
  foreign key (org_id,arrival_id) references public.clinic_arrivals(org_id,id) on delete cascade,
  foreign key (org_id,case_id) references public.clinic_workflow_cases(org_id,id) on delete cascade
);
alter table clinic_cutover.consultation_arrivals enable row level security;
alter table clinic_cutover.consultation_arrivals force row level security;
revoke all on clinic_cutover.consultation_arrivals from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_doctor_arrivals(owner_scope uuid)
returns table(id uuid,name text,arrived_at timestamptz,visit_kind text)
language sql stable security definer set search_path=pg_catalog,public as $$
  select a.id,c.display_name,a.arrived_at,a.visit_kind
  from public.clinic_arrivals a
  join public.clinic_workflow_staff s on s.org_id=a.org_id and s.role='doctor'
    and s.profile_id::text=current_setting('app.current_profile_id',true)
  join public.crm_contacts c on c.id=a.contact_id and c.org_id=a.org_id::text and c.deleted_at is null
    and (owner_scope is null or c.owner_id=owner_scope)
  where public.clinic_runtime_admitted(a.org_id) and a.status='waiting' and a.visit_kind is not null
    and a.clinic_day=(now() at time zone 'America/Lima')::date
    and not exists(select from clinic_cutover.consultation_arrivals h
      where h.org_id=a.org_id and h.arrival_id=a.id and h.clinician<>s.profile_id)
  order by a.arrived_at,a.id limit 250
$$;

create function public.clinic_open_consultation_arrival(target uuid, owner_scope uuid)
returns uuid language plpgsql security definer set search_path=pg_catalog,public as $$
declare arrival record; visit uuid; assigned uuid;
begin
  select a.org_id,a.id,a.contact_id,s.profile_id into arrival
    from public.clinic_arrivals a
    join public.clinic_workflow_staff s on s.org_id=a.org_id and s.role='doctor'
      and s.profile_id::text=current_setting('app.current_profile_id',true)
    join public.crm_contacts c on c.org_id=a.org_id::text and c.id=a.contact_id and c.deleted_at is null
      and (owner_scope is null or c.owner_id=owner_scope)
    where a.id=target and public.clinic_runtime_admitted(a.org_id) and a.status='waiting'
      and a.visit_kind='consultation' and a.clinic_day=(now() at time zone 'America/Lima')::date
    for update of a,c;
  if not found then return null; end if;
  select case_id,clinician into visit,assigned from clinic_cutover.consultation_arrivals h
    where h.org_id=arrival.org_id and h.arrival_id=arrival.id;
  if found then return case when assigned=arrival.profile_id then visit else null end; end if;
  visit:=gen_random_uuid();
  insert into public.clinic_workflow_cases(org_id,id,contact_id,creator,domain,body,revision)
    values(arrival.org_id,visit,arrival.contact_id,arrival.profile_id,'clinical',
      '{"consultation":null,"controls":[],"corrections":[],"initialProcedures":[]}'::jsonb,0);
  insert into clinic_cutover.consultation_arrivals(org_id,arrival_id,case_id,clinician)
    values(arrival.org_id,arrival.id,visit,arrival.profile_id);
  return visit;
end $$;

-- Claim only the explicitly selected arrival, during the signed save. A
-- retired or already closed entry must not consume a later arrival.
create function public.clinic_finish_consultation_arrival(visit uuid)
returns void language sql security definer set search_path=pg_catalog,public as $$
  update public.clinic_arrivals a set status='attended',closed_at=now(),closed_by=h.clinician
  from clinic_cutover.consultation_arrivals h join public.clinic_workflow_cases w on w.org_id=h.org_id and w.id=h.case_id
  join public.clinic_workflow_staff s on s.org_id=h.org_id and s.profile_id=h.clinician and s.role='doctor'
  where h.case_id=visit and h.clinician::text=current_setting('app.current_profile_id',true)
    and h.org_id=a.org_id and h.arrival_id=a.id and w.contact_id=a.contact_id
    and exists(select from public.crm_contacts c where c.org_id=w.org_id::text and c.id=w.contact_id and c.deleted_at is null)
    and w.domain='clinical' and w.body#>>'{consultation,profile}'=h.clinician::text
    and w.body#>>'{consultation,finalized}'='true'
    and public.clinic_runtime_admitted(h.org_id) and a.status='waiting' and a.visit_kind='consultation'
    and a.clinic_day=(now() at time zone 'America/Lima')::date
    and a.clinic_day=((w.body#>>'{consultation,at}')::timestamptz at time zone 'America/Lima')::date
$$;
revoke all on function public.clinic_doctor_arrivals(uuid),public.clinic_open_consultation_arrival(uuid,uuid),
  public.clinic_finish_consultation_arrival(uuid) from public,anon,authenticated,service_role;
grant execute on function public.clinic_doctor_arrivals(uuid),public.clinic_open_consultation_arrival(uuid,uuid),
  public.clinic_finish_consultation_arrival(uuid) to app_ledger;
