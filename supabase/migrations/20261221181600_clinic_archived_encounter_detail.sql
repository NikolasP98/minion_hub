-- Existing timeline and folder grants carry no authority to read narrative.
-- A reviewed approval is attached to the same clinician, contact and snapshot.
create table clinic_cutover.history_narrative_grants (
  org_id uuid not null,
  contact_id uuid not null,
  profile_id uuid not null,
  snapshot_id uuid not null,
  source_patient text not null,
  approval_ref text not null check (btrim(approval_ref)<>''),
  primary key (org_id,contact_id,profile_id,snapshot_id,source_patient),
  foreign key (org_id,contact_id,profile_id)
    references clinic_cutover.history_grants(org_id,contact_id,profile_id) on delete cascade,
  foreign key (org_id,snapshot_id) references clinic_cutover.snapshots(org_id,id) on delete cascade
);
alter table clinic_cutover.history_narrative_grants enable row level security;
alter table clinic_cutover.history_narrative_grants force row level security;
revoke all on clinic_cutover.history_narrative_grants from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_imported_history_with_access(visit uuid, owner_scope uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  with history as materialized (
    select public.clinic_imported_history(visit,owner_scope) payload
  )
  select h.payload || jsonb_build_object('canOpenDetail',exists(
    select from public.clinic_workflow_cases w
    join clinic_cutover.history_grants g on g.org_id=w.org_id and g.contact_id=w.contact_id
    join clinic_cutover.history_narrative_grants n on n.org_id=g.org_id and n.contact_id=g.contact_id
      and n.profile_id=g.profile_id and n.snapshot_id=g.snapshot_id and n.source_patient=g.source_patient
    join clinic_cutover.snapshots s on s.org_id=g.org_id and s.id=g.snapshot_id
    where w.org_id::text=current_setting('app.current_org_id',true) and w.id=visit
      and g.profile_id::text=current_setting('app.current_profile_id',true)
      and s.source_cutoff=(h.payload->>'snapshotAt')::timestamptz
  ))
  from history h
$$;
revoke all on function public.clinic_imported_history_with_access(uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.clinic_imported_history_with_access(uuid,uuid) to app_ledger;

-- Only return explicitly supported text fields. A malformed value in an
-- otherwise allowed field must not serialize a nested source record.
create function clinic_cutover.archive_text_fields(payload jsonb, allowed text[])
returns jsonb language sql immutable set search_path=pg_catalog as $$
  select coalesce(jsonb_object_agg(e.key,e.value),'{}'::jsonb)
  from jsonb_each(payload) e where e.key=any(allowed) and jsonb_typeof(e.value)='string'
$$;
revoke all on function clinic_cutover.archive_text_fields(jsonb,text[])
  from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_archived_encounter(visit uuid, owner_scope uuid, entry_kind text, entry_ref text)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  -- Reuse the timeline's case, contact, identity uniqueness, and snapshot
  -- authority. Only entries offered by that projection can be opened.
  with history as materialized (
    select public.clinic_imported_history_with_access(visit,owner_scope) payload
  ), selected as materialized (
    select event,s.org_id,s.id snapshot_id,h.payload->>'snapshotAt' snapshot_at
    from history h cross join lateral jsonb_array_elements(h.payload->'events') event
    join clinic_cutover.snapshots s on s.org_id::text=current_setting('app.current_org_id',true)
      and s.source_cutoff=(h.payload->>'snapshotAt')::timestamptz
    where h.payload->>'canOpenDetail'='true' and entry_kind in ('consultation','control')
      and event->>'kind'=entry_kind and event->>'reference'=entry_ref
  ), encounter as (
    select s.*,r.payload,
      case when entry_kind='consultation' then 'id_consulta' else 'id_control' end parent_column,
      case when entry_kind='consultation' then 'id_control' else 'id_consulta' end alternate_parent
    from selected s join clinic_cutover.records r on r.org_id=s.org_id and r.snapshot_id=s.snapshot_id
      and r.source_table=case when entry_kind='consultation' then 'public.consulta_clinica' else 'public.control_clinico' end
      and r.source_key=entry_ref
  )
  select jsonb_build_object(
    'event',e.event,'snapshotAt',e.snapshot_at,
    'narrative',clinic_cutover.archive_text_fields(e.payload,case when entry_kind='consultation'
      then array['motivo_consulta'] else array['motivo_control','evolucion','hallazgos','indicaciones','proximo_control_sugerido'] end),
    'examination',(
      select case when count(*)=1 then max(case when jsonb_typeof(r.payload->'examen_preferencial')='string'
        then r.payload->>'examen_preferencial' end)
        end from clinic_cutover.records r
      where r.org_id=e.org_id and r.snapshot_id=e.snapshot_id and r.source_table='public.examen_fisico'
        and r.payload->>e.parent_column=entry_ref and r.payload->>e.alternate_parent is null
    ),
    'planObservations',(
      select case when count(*)=1 then max(case when jsonb_typeof(r.payload->'observaciones')='string'
        then r.payload->>'observaciones' end)
        end from clinic_cutover.records r
      where r.org_id=e.org_id and r.snapshot_id=e.snapshot_id and r.source_table='public.plan_trabajo'
        and r.payload->>e.parent_column=entry_ref and r.payload->>e.alternate_parent is null
    ),
    'diagnoses',coalesce((
      select jsonb_agg(clinic_cutover.archive_text_fields(r.payload,
        array['codigo_cie10','descripcion','tipo_diagnostico','observacion'])
        order by length(r.source_key),r.source_key)
      from clinic_cutover.records r
      where entry_kind='consultation' and r.org_id=e.org_id and r.snapshot_id=e.snapshot_id
        and r.source_table='public.diagnostico' and r.payload->>'id_consulta'=entry_ref
        and jsonb_typeof(r.payload->'descripcion')='string'
    ),'[]'::jsonb))
  from encounter e
$$;
revoke all on function public.clinic_archived_encounter(uuid,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.clinic_archived_encounter(uuid,uuid,text,text) to app_ledger;
