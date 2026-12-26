create function clinic_cutover.consultation_day_matches(
  arrival_day date, encounter_at timestamptz, settled_at timestamptz
)
returns boolean language sql immutable strict set search_path=pg_catalog as $$
  select arrival_day=(encounter_at at time zone 'America/Lima')::date
    and arrival_day=(settled_at at time zone 'America/Lima')::date
$$;
revoke all on function clinic_cutover.consultation_day_matches(date,timestamptz,timestamptz)
  from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_settle_consultation_arrival(visit uuid, signed_revision integer, owner_scope uuid)
returns text language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  linked clinic_cutover.consultation_arrivals%rowtype;
  locked record;
  settled_at timestamptz;
begin
  select h.* into linked from clinic_cutover.consultation_arrivals h
    where h.org_id::text=current_setting('app.current_org_id',true) and h.case_id=visit;
  if not found then return 'standalone'; end if;

  select a.status,a.clinic_day,(w.body#>>'{consultation,at}')::timestamptz encounter_at
  into locked
  from public.clinic_arrivals a
  join public.clinic_workflow_cases w on w.org_id=a.org_id and w.id=linked.case_id and w.contact_id=a.contact_id
  join public.clinic_workflow_staff s on s.org_id=w.org_id and s.profile_id=linked.clinician and s.role='doctor'
  join public.clinic_workflow_revisions r on r.org_id=w.org_id and r.case_id=w.id
    and r.revision=w.revision and r.event='consultation' and r.actor=linked.clinician
  join public.crm_contacts c on c.org_id=w.org_id::text and c.id=w.contact_id and c.deleted_at is null
    and (owner_scope is null or c.owner_id=owner_scope)
  where a.org_id=linked.org_id and a.id=linked.arrival_id and a.visit_kind='consultation'
    and linked.clinician::text=current_setting('app.current_profile_id',true)
    and public.clinic_runtime_admitted(linked.org_id)
    and w.domain='clinical' and w.revision=signed_revision
    and w.body#>>'{consultation,profile}'=linked.clinician::text
    and w.body#>>'{consultation,finalized}'='true'
  for update of a,c;

  if not found or locked.status<>'waiting' then return 'rejected'; end if;
  -- A transaction can begin before midnight and acquire the arrival lock after it.
  settled_at:=clock_timestamp();
  if clinic_cutover.consultation_day_matches(locked.clinic_day,locked.encounter_at,settled_at)
       is not true then return 'rejected'; end if;
  update public.clinic_arrivals set status='attended',closed_at=settled_at,closed_by=linked.clinician
    where org_id=linked.org_id and id=linked.arrival_id and status='waiting';
  return case when found then 'attended' else 'rejected' end;
end $$;
revoke all on function public.clinic_settle_consultation_arrival(uuid,integer,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.clinic_settle_consultation_arrival(uuid,integer,uuid) to app_ledger;

-- Retain the previous signature during rollout. Its void caller cannot
-- consume a checked result, so an invalid linked arrival aborts the save.
create or replace function public.clinic_finish_consultation_arrival(visit uuid)
returns void language plpgsql security definer set search_path=pg_catalog,public as $$
declare signed_revision integer;
begin
  select w.revision into signed_revision from public.clinic_workflow_cases w
    where w.org_id::text=current_setting('app.current_org_id',true) and w.id=visit;
  if public.clinic_settle_consultation_arrival(visit,signed_revision,null)='rejected' then
    raise exception using errcode='23514', message='Consultation arrival could not be settled';
  end if;
end $$;
