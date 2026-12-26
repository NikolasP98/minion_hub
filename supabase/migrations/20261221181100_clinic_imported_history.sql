-- A reviewed grant freezes the exact patient and archive cut-off. The app
-- can request a narrow history projection but has no access to source JSON.
create table clinic_cutover.history_grants (
  org_id uuid not null,
  contact_id uuid not null references public.crm_contacts(id) on delete cascade,
  profile_id uuid not null,
  snapshot_id uuid not null,
  patient_table text generated always as ('public.paciente'::text) stored,
  source_patient text not null,
  approval_ref text not null check (btrim(approval_ref)<>''),
  primary key (org_id,contact_id,profile_id),
  foreign key (org_id,profile_id) references public.clinic_workflow_staff(org_id,profile_id) on delete cascade,
  foreign key (org_id,snapshot_id,patient_table,source_patient)
    references clinic_cutover.records(org_id,snapshot_id,source_table,source_key) on delete cascade
);
alter table clinic_cutover.history_grants enable row level security;
alter table clinic_cutover.history_grants force row level security;
revoke all on clinic_cutover.history_grants from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_imported_history(visit uuid, owner_scope uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  with permitted as (
    select g.org_id,g.snapshot_id,g.source_patient,s.source_cutoff
    from public.clinic_workflow_clinical_scope(visit) scoped
    join clinic_cutover.history_grants g on g.org_id=scoped.org_id and g.contact_id=scoped.contact_id
      and g.profile_id::text=current_setting('app.current_profile_id',true)
    join clinic_cutover.snapshots s on s.org_id=g.org_id and s.id=g.snapshot_id
    join public.crm_contacts c on c.id=g.contact_id and c.org_id=g.org_id::text and c.deleted_at is null
      and (owner_scope is null or c.owner_id=owner_scope)
      and c.custom_fields#>>'{_import,source}'='bp' and c.custom_fields#>>'{_import,table}'='paciente'
      and c.custom_fields#>>'{_import,id}'=g.source_patient
    where not exists(select from public.crm_contacts duplicate
      where duplicate.org_id=c.org_id and duplicate.deleted_at is null and duplicate.id<>c.id
        and duplicate.custom_fields#>>'{_import,source}'='bp'
        and duplicate.custom_fields#>>'{_import,table}'='paciente'
        and duplicate.custom_fields#>>'{_import,id}'=g.source_patient)
  ), consultations as materialized (
    select r.org_id,r.snapshot_id,r.source_key,left(r.payload->>'fecha_hora',64) moment
    from permitted p join clinic_cutover.records r on r.org_id=p.org_id and r.snapshot_id=p.snapshot_id
      and r.source_table='public.consulta_clinica' and r.payload->>'id_paciente'=p.source_patient
  ), events as (
    select 'consultation' kind,c.source_key,c.source_key consultation_ref,c.moment,null::text status
    from consultations c
    union all
    select 'control',r.source_key,c.source_key,left(coalesce(r.payload->>'fecha_realizacion',r.payload->>'fecha_programada'),64),
      left(r.payload->>'estado',50)
    from consultations c join clinic_cutover.records r on r.org_id=c.org_id and r.snapshot_id=c.snapshot_id
      and r.source_table='public.control_clinico' and r.payload->>'id_consulta'=c.source_key
  ), dated_events as (
    select *,case when pg_input_is_valid(moment,'timestamptz') then moment::timestamptz end occurred_at
    from events
  ), bounded_events as (
    select *,row_number() over (order by occurred_at desc nulls last,kind,source_key) pos
    from dated_events order by occurred_at desc nulls last,kind,source_key limit 101
  )
  select jsonb_build_object('snapshotAt',p.source_cutoff,'folder',(
    select case when count(*)=1 then jsonb_build_object(
      'code',left(max(r.payload->>'codigo_carpeta'),120),
      'physicalCode',left(max(r.payload->>'codigo_fisico'),120),
      'location',left(max(r.payload->>'ubicacion_fisica'),240)) end
    from clinic_cutover.records r where r.org_id=p.org_id and r.snapshot_id=p.snapshot_id
      and r.source_table='public.historia_clinica' and r.payload->>'id_paciente'=p.source_patient
  ),'events',coalesce((select jsonb_agg(jsonb_build_object(
    'kind',e.kind,'reference',e.source_key,'consultation',e.consultation_ref,'at',e.moment,'status',e.status) order by e.pos)
    from bounded_events e where e.pos<=100),'[]'::jsonb),
    'truncated',exists(select from bounded_events where pos=101))
  from permitted p
$$;
revoke all on function public.clinic_imported_history(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.clinic_imported_history(uuid,uuid) to app_ledger;
