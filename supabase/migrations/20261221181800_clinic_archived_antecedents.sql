-- Source chronological order is (actual timestamp, consultation before
-- control, numeric encounter id). Undated consultations stand alone.
create function clinic_cutover.archived_visit_instant(value text)
returns timestamptz language sql stable set search_path=pg_catalog as $$
  select case when value ~ '^[0-9]{4,6}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$'
    and pg_input_is_valid(value,'timestamptz') then value::timestamptz end
$$;
revoke all on function clinic_cutover.archived_visit_instant(text) from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_archived_encounter_with_history(visit uuid, owner_scope uuid, entry_kind text, entry_ref text)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  with approved as materialized (
    select public.clinic_archived_encounter_clinical(visit,owner_scope,entry_kind,entry_ref) payload
  ), selected as materialized (
    select a.payload,s.org_id,s.id snapshot_id,parent.payload->>'id_paciente' patient,
      clinic_cutover.archived_visit_instant(a.payload#>>'{event,at}') cutoff
    from approved a join clinic_cutover.snapshots s
      on s.org_id::text=current_setting('app.current_org_id',true)
      and s.source_cutoff=(a.payload->>'snapshotAt')::timestamptz
    join clinic_cutover.records parent on parent.org_id=s.org_id and parent.snapshot_id=s.id
      and parent.source_table='public.consulta_clinica'
      and parent.source_key=a.payload#>>'{event,consultation}'
  ), visits as materialized (
    select c.source_key reference,cl.occurred,c.org_id,c.snapshot_id
    from selected s join clinic_cutover.records c on c.org_id=s.org_id and c.snapshot_id=s.snapshot_id
      and c.source_table='public.consulta_clinica' and c.payload->>'id_paciente'=s.patient
    cross join lateral (select clinic_cutover.archived_visit_instant(c.payload->>'fecha_hora') occurred) cl
    where (entry_kind='consultation' and c.source_key=entry_ref and c.payload->>'fecha_hora' is null)
      or (entry_kind='consultation' and (cl.occurred,length(c.source_key),c.source_key)
            <= (s.cutoff,length(entry_ref),entry_ref))
      or (entry_kind='control' and cl.occurred<=s.cutoff and exists(
        select from clinic_cutover.records control
        where control.org_id=s.org_id and control.snapshot_id=s.snapshot_id
          and control.source_table='public.control_clinico' and control.source_key=entry_ref
          and control.payload->>'estado'='REALIZADO'
          and clinic_cutover.archived_visit_instant(control.payload->>'fecha_realizacion')=s.cutoff
      ))
  ), records as materialized (
    select v.*,a.source_key,a.payload,count(*) over (partition by v.reference) matches
    from visits v join clinic_cutover.records a on a.org_id=v.org_id and a.snapshot_id=v.snapshot_id
      and a.source_table='public.antecedente_clinico' and a.payload->>'id_consulta'=v.reference
  ), fields(field, value_type, child_table, required_field, text_fields, numeric_field) as (
    values
      ('alcohol','string',null,null,null::text[],null),
      ('tabaco','string',null,null,null,null),
      ('actividad_fisica','string',null,null,null,null),
      ('consumo_agua','number',null,null,null,null),
      ('horas_sueno','number',null,null,null,null),
      ('antecedentes_patologicos','string',null,null,null,null),
      ('antecedentes_quirurgicos','string',null,null,null,null),
      ('medicacion_actual','string',null,null,null,null),
      ('alergias',null,'public.antecedente_alergia','sustancia',array['sustancia','reaccion','gravedad','observacion'],null),
      ('sustancias',null,'public.antecedente_sustancia','nombre_sustancia',array['tipo_sustancia','nombre_sustancia','frecuencia','observacion'],'cantidad'),
      ('alimentarios',null,'public.antecedente_alimentario','tipo_habito',array['tipo_habito','frecuencia','observacion'],null),
      ('hospitalizaciones',null,'public.antecedente_hospitalizacion','motivo',array['motivo','centro','observacion','fecha_inicio','fecha_fin'],null)
  ), observations as (
    select f.field,r.reference,r.occurred,
      coalesce(jsonb_typeof(r.payload->'campos_retirados')='array' and (r.payload->'campos_retirados') ? f.field,false) retired,
      case when jsonb_typeof(r.payload->f.field)=f.value_type then nullif(r.payload->>f.field,'') end value,
      items.rows
    from records r cross join fields f
    left join lateral (
      select jsonb_agg(clinic_cutover.archive_text_fields(child.payload,f.text_fields)
        || case when jsonb_typeof(child.payload->f.numeric_field)='number'
          then jsonb_build_object(f.numeric_field,child.payload->>f.numeric_field) else '{}'::jsonb end
        order by length(child.source_key),child.source_key) rows
      from clinic_cutover.records child where child.org_id=r.org_id and child.snapshot_id=r.snapshot_id
        and child.source_table=f.child_table and child.payload->>'id_antecedente'=r.source_key
        and jsonb_typeof(child.payload->f.required_field)='string' and child.payload->>f.required_field<>''
    ) items on f.child_table is not null
    where r.matches=1 and r.reference ~ '^[1-9][0-9]{0,18}$'
  ), effective as (
    select distinct on (field) field,reference,retired,value,rows
    from observations where retired or value is not null or rows is not null
    order by field,occurred desc nulls last,length(reference) desc,reference desc
  )
  select s.payload || jsonb_build_object('antecedents',coalesce((
    select jsonb_agg(jsonb_build_object('field',field,'reference',reference,'retired',retired,
      'value',case when not retired then value end,'rows',case when not retired then rows end)
      order by field)
    from effective
    -- Two antecedent rows for a consultation cannot occur in the source
    -- schema. Withhold the fold if an archived snapshot violates that rule.
    where not exists(select from records where matches<>1)
  ),'[]'::jsonb))
  from selected s
$$;
revoke all on function public.clinic_archived_encounter_with_history(uuid,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.clinic_archived_encounter_with_history(uuid,uuid,text,text) to app_ledger;
