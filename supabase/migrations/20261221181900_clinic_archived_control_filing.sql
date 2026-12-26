-- A historical narrative grant does not authorize a filing preparation.
-- No application role can provision the separate, exact approval.
create table clinic_cutover.control_filing_grants (
  id uuid primary key,
  org_id uuid not null,
  case_id uuid not null,
  contact_id uuid not null,
  profile_id uuid not null,
  snapshot_id uuid not null,
  source_patient text not null,
  control_ref text not null check (control_ref ~ '^[1-9][0-9]{0,18}$'),
  approval_ref text not null check (btrim(approval_ref)<>''),
  unique (org_id,case_id,profile_id,snapshot_id,control_ref),
  foreign key (org_id,case_id) references public.clinic_workflow_cases(org_id,id) on delete cascade,
  foreign key (org_id,contact_id,profile_id,snapshot_id,source_patient)
    references clinic_cutover.history_narrative_grants(org_id,contact_id,profile_id,snapshot_id,source_patient) on delete cascade
);
create table clinic_cutover.control_filing_receipts (
  org_id uuid not null,
  profile_id uuid not null,
  request_id uuid not null,
  grant_id uuid not null,
  case_id uuid not null,
  snapshot_id uuid not null,
  control_ref text not null,
  approval_ref text not null,
  content_digest bytea not null check (octet_length(content_digest)=32),
  recorded_at timestamptz not null default statement_timestamp(),
  primary key (org_id,profile_id,request_id)
);
alter table clinic_cutover.control_filing_grants enable row level security;
alter table clinic_cutover.control_filing_grants force row level security;
alter table clinic_cutover.control_filing_receipts enable row level security;
alter table clinic_cutover.control_filing_receipts force row level security;
revoke all on clinic_cutover.control_filing_grants,clinic_cutover.control_filing_receipts
  from public,anon,authenticated,service_role,app_ledger;

create function clinic_cutover.control_filing(visit uuid, owner_scope uuid, entry_ref text)
returns table (grant_id uuid, org_id uuid, profile_id uuid, snapshot_id uuid, approval_ref text, packet jsonb)
language sql stable set search_path=pg_catalog,public as $$
  with approval as materialized (
    select g.*,s.source_cutoff,co.payload control
    from public.clinic_workflow_clinical_scope(visit) scoped
    join clinic_cutover.control_filing_grants g
      on g.org_id=scoped.org_id and g.case_id=scoped.id and g.contact_id=scoped.contact_id
      and g.profile_id::text=current_setting('app.current_profile_id',true) and g.control_ref=entry_ref
    join public.clinic_workflow_staff staff
      on staff.org_id=g.org_id and staff.profile_id=g.profile_id and staff.print_documents
    join clinic_cutover.snapshots s on s.org_id=g.org_id and s.id=g.snapshot_id
    join clinic_cutover.records co on co.org_id=g.org_id and co.snapshot_id=g.snapshot_id
      and co.source_table='public.control_clinico' and co.source_key=g.control_ref
    where co.payload->>'estado'='REALIZADO'
      and clinic_cutover.archived_visit_instant(co.payload->>'fecha_realizacion') is not null
  ), permitted as materialized (
    select a.*,public.clinic_archived_encounter_clinical(visit,owner_scope,'control',a.control_ref) detail,
      public.clinic_imported_history(visit,owner_scope) history
    from approval a
  )
  select p.id,p.org_id,p.profile_id,p.snapshot_id,p.approval_ref,jsonb_build_object(
    'caseId',p.case_id,'grantId',p.id,'encounter',p.detail,
    'patientReference',p.source_patient,
    'patient',clinic_cutover.archive_text_fields(patient.payload,array['nombres','apellidos','tipo_documento','numero_documento']),
    'practitioner',clinic_cutover.archive_text_fields(practitioner.payload,array['nombres','apellidos','tipo_profesional','colegiatura']),
    'folder',p.history->'folder')
  from permitted p
  join clinic_cutover.records patient on patient.org_id=p.org_id and patient.snapshot_id=p.snapshot_id
    and patient.source_table='public.paciente' and patient.source_key=p.source_patient
  join clinic_cutover.records practitioner on practitioner.org_id=p.org_id and practitioner.snapshot_id=p.snapshot_id
    and practitioner.source_table='public.medico' and practitioner.source_key=p.control->>'id_medico'
  where (p.detail->>'snapshotAt')::timestamptz=p.source_cutoff
    and p.history->'snapshotAt'=p.detail->'snapshotAt'
    and jsonb_typeof(patient.payload->'nombres')='string' and btrim(patient.payload->>'nombres')<>''
    and jsonb_typeof(patient.payload->'apellidos')='string' and btrim(patient.payload->>'apellidos')<>''
    and jsonb_typeof(practitioner.payload->'nombres')='string' and btrim(practitioner.payload->>'nombres')<>''
    and jsonb_typeof(practitioner.payload->'apellidos')='string' and btrim(practitioner.payload->>'apellidos')<>''
    and practitioner.payload->>'tipo_profesional' in ('MEDICO','COSMIATRA','OBSTETRA')
    and (practitioner.payload->>'tipo_profesional'<>'MEDICO' or
      (jsonb_typeof(practitioner.payload->'colegiatura')='string' and btrim(practitioner.payload->>'colegiatura')<>''))
$$;
revoke all on function clinic_cutover.control_filing(uuid,uuid,text)
  from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_control_filing_offer(visit uuid, owner_scope uuid, entry_ref text)
returns uuid language sql stable security definer set search_path=pg_catalog,public as $$
  select grant_id from clinic_cutover.control_filing(visit,owner_scope,entry_ref)
$$;
revoke all on function public.clinic_control_filing_offer(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.clinic_control_filing_offer(uuid,uuid,text) to app_ledger;

-- Serialize the request key, then authorize, prepare and record the receipt
-- in one statement. Retain only provenance and a digest in the audit ledger.
create function public.clinic_prepare_control_filing(visit uuid, owner_scope uuid, entry_ref text, approval uuid, request uuid)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog,public as $$
declare prepared jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(
    current_setting('app.current_org_id',true) || ':' ||
    current_setting('app.current_profile_id',true) || ':control_filing:' || request::text,0));
  with authorized as materialized (
    select f.*,sha256(convert_to(f.packet::text,'UTF8')) digest
    from clinic_cutover.control_filing(visit,owner_scope,entry_ref) f
    where f.grant_id=approval
  ), recorded as (
    insert into clinic_cutover.control_filing_receipts
      (org_id,profile_id,request_id,grant_id,case_id,snapshot_id,control_ref,approval_ref,content_digest)
    select a.org_id,a.profile_id,request,a.grant_id,visit,a.snapshot_id,entry_ref,a.approval_ref,a.digest
    from authorized a
    on conflict do nothing
    returning recorded_at
  ), receipt as (
    select recorded_at from recorded
    union all
    select r.recorded_at
    from authorized a join clinic_cutover.control_filing_receipts r
      on r.org_id=a.org_id and r.profile_id=a.profile_id and r.request_id=request
      and r.grant_id=a.grant_id and r.case_id=visit and r.snapshot_id=a.snapshot_id
      and r.control_ref=entry_ref and r.approval_ref=a.approval_ref and r.content_digest=a.digest
  )
  select a.packet || jsonb_build_object('requestId',request,'recordedAt',r.recorded_at)
    into prepared from authorized a cross join receipt r;
  return prepared;
end
$$;
revoke all on function public.clinic_prepare_control_filing(uuid,uuid,text,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.clinic_prepare_control_filing(uuid,uuid,text,uuid,uuid) to app_ledger;
