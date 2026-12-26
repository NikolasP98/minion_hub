-- Record the explicit arrival in the signed revision. A prior completed
-- control may not be reused later to consume a different walk-in.
alter table public.clinic_workflow_revisions add column control_arrival_id uuid,
  add constraint clinic_control_arrival_revision_type check (control_arrival_id is null or event='complete'),
  add constraint clinic_control_arrival_revision_target foreign key (org_id,control_arrival_id)
    references public.clinic_arrivals(org_id,id);

-- Preserve which completed control consumed the walk-in, alongside the
-- occurrence revision and the clinician who signed it.
create table clinic_cutover.control_arrivals (
  org_id uuid not null,
  arrival_id uuid not null,
  case_id uuid not null,
  revision integer not null,
  control_key text not null,
  clinician uuid not null references public.profiles(id),
  primary key (org_id,arrival_id),
  foreign key (org_id,arrival_id) references public.clinic_arrivals(org_id,id) on delete cascade,
  foreign key (org_id,case_id,revision) references public.clinic_workflow_revisions(org_id,case_id,revision)
);
alter table clinic_cutover.control_arrivals enable row level security;
alter table clinic_cutover.control_arrivals force row level security;
revoke all on clinic_cutover.control_arrivals from public,anon,authenticated,service_role,app_ledger;

create function clinic_cutover.control_arrival_patient(target uuid, owner_scope uuid)
returns table(org_id uuid,contact_id uuid,clinic_day date,clinician uuid)
language sql stable set search_path=pg_catalog,public as $$
  select a.org_id,a.contact_id,a.clinic_day,s.profile_id
  from public.clinic_arrivals a
  join public.clinic_workflow_staff s on s.org_id=a.org_id and s.role='doctor'
    and s.profile_id::text=current_setting('app.current_profile_id',true)
  join public.crm_contacts c on c.id=a.contact_id and c.org_id=a.org_id::text
    and c.deleted_at is null and (owner_scope is null or c.owner_id=owner_scope)
  where a.id=target and public.clinic_runtime_admitted(a.org_id) and a.status='waiting'
    and a.visit_kind='control' and a.clinic_day=(now() at time zone 'America/Lima')::date
$$;
revoke all on function clinic_cutover.control_arrival_patient(uuid,uuid) from public,anon,authenticated,service_role,app_ledger;

-- Show scheduled controls first. If none remain within the admitted cases,
-- expose verified case choices so the doctor can schedule a control explicitly.
create function public.clinic_control_arrival_choices(target uuid, owner_scope uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  with arrival as materialized (
    select * from clinic_cutover.control_arrival_patient(target,owner_scope)
  ), choices as (
    select w.id case_id,w.body#>>'{consultation,at}' consultation_at,
      control->>'id' control_key,control->>'scheduled' scheduled_at
    from arrival a join public.clinic_workflow_cases w on w.org_id=a.org_id and w.contact_id=a.contact_id
    cross join lateral public.clinic_workflow_clinical_scope(w.id) scoped
    left join lateral jsonb_array_elements(w.body->'controls') control on control->>'status'='scheduled'
    where w.domain='clinical' and w.body#>>'{consultation,finalized}'='true'
  ), limited as (
    select * from choices c where c.control_key is not null
      or not exists(select from choices scheduled where scheduled.control_key is not null)
    order by c.scheduled_at nulls last,c.consultation_at desc,c.case_id,c.control_key limit 100
  )
  select case when exists(select from arrival) then coalesce((select jsonb_agg(jsonb_build_object(
    'caseId',l.case_id,'consultationAt',l.consultation_at,'controlId',l.control_key,'scheduledAt',l.scheduled_at
  ) order by l.scheduled_at nulls last,l.consultation_at desc,l.case_id,l.control_key) from limited l),'[]'::jsonb) end
$$;

create function public.clinic_finish_control_arrival(target uuid, visit uuid, control_key text, version integer, owner_scope uuid)
returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
declare completed record;
begin
  select a.org_id,a.clinician into completed
  from clinic_cutover.control_arrival_patient(target,owner_scope) a
  join public.clinic_workflow_clinical_scope(visit) scoped on scoped.org_id=a.org_id and scoped.contact_id=a.contact_id
  join public.clinic_workflow_cases w on w.org_id=scoped.org_id and w.id=scoped.id and w.revision=version
  join public.clinic_workflow_revisions r on r.org_id=w.org_id and r.case_id=w.id
    and r.revision=w.revision and r.event='complete' and r.actor=a.clinician and r.control_arrival_id=target
  join public.crm_contacts c on c.id=a.contact_id and c.org_id=a.org_id::text and c.deleted_at is null
    and (owner_scope is null or c.owner_id=owner_scope)
  cross join lateral jsonb_array_elements(w.body->'controls') control
  where control->>'id'=control_key and control->>'status'='completed'
    and control->>'clinician'=a.clinician::text
    and a.clinic_day=((control->>'attendedAt')::timestamptz at time zone 'America/Lima')::date
  for update of c;
  if not found then return false; end if;
  update public.clinic_arrivals set status='attended',closed_at=now(),closed_by=completed.clinician
    where org_id=completed.org_id and id=target and status='waiting' and visit_kind='control';
  if not found then return false; end if;
  insert into clinic_cutover.control_arrivals(org_id,arrival_id,case_id,revision,control_key,clinician)
    values(completed.org_id,target,visit,version,control_key,completed.clinician);
  return true;
end $$;
revoke all on function public.clinic_control_arrival_choices(uuid,uuid),
  public.clinic_finish_control_arrival(uuid,uuid,text,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function public.clinic_control_arrival_choices(uuid,uuid),
  public.clinic_finish_control_arrival(uuid,uuid,text,integer,uuid) to app_ledger;
