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
    select a.payload,s.org_id,s.id snapshot_id,parent.payload->>'id_paciente' patient
    from approved a join clinic_cutover.snapshots s
      on s.org_id::text=current_setting('app.current_org_id',true)
      and s.source_cutoff=(a.payload->>'snapshotAt')::timestamptz
    join clinic_cutover.records parent on parent.org_id=s.org_id and parent.snapshot_id=s.id
      and parent.source_table='public.consulta_clinica'
      and parent.source_key=a.payload#>>'{event,consultation}'
  ), consultations as materialized (
    select c.source_key reference,c.org_id,c.snapshot_id,
      clinic_cutover.archived_visit_instant(c.payload->>'fecha_hora') occurred,
      c.payload->>'fecha_hora' is null undated
    from selected s join clinic_cutover.records c on c.org_id=s.org_id and c.snapshot_id=s.snapshot_id
      and c.source_table='public.consulta_clinica' and c.payload->>'id_paciente'=s.patient
    where c.source_key ~ '^[1-9][0-9]{0,18}$'
  ), patient_visits as materialized (
    select c.*,0 kind from consultations c
    union all
    select co.source_key,c.org_id,c.snapshot_id,
      clinic_cutover.archived_visit_instant(co.payload->>'fecha_realizacion'),false,1
    from consultations c join clinic_cutover.records co on co.org_id=c.org_id and co.snapshot_id=c.snapshot_id
      and co.source_table='public.control_clinico' and co.payload->>'id_consulta'=c.reference
    where co.payload->>'estado'='REALIZADO' and co.source_key ~ '^[1-9][0-9]{0,18}$'
  ), visits as materialized (
    select v.*
    from patient_visits v cross join patient_visits cutoff
    where cutoff.reference=entry_ref and cutoff.kind=case when entry_kind='consultation' then 0 else 1 end
      and ((cutoff.undated and v.kind=cutoff.kind and v.reference=cutoff.reference)
        or (v.occurred,v.kind,length(v.reference),v.reference)
          <= (cutoff.occurred,cutoff.kind,length(cutoff.reference),cutoff.reference))
  ), records as materialized (
    select v.*,a.source_key,a.payload,count(*) over (partition by v.reference) matches
    from visits v join clinic_cutover.records a on a.org_id=v.org_id and a.snapshot_id=v.snapshot_id
      and a.source_table='public.antecedente_clinico' and a.payload->>'id_consulta'=v.reference
    where v.kind=0
  ), fields(field, value_type, child_table, text_fields, numeric_field) as (
    values
      ('alcohol','string',null,null::text[],null),
      ('tabaco','string',null,null,null),
      ('actividad_fisica','string',null,null,null),
      ('consumo_agua','number',null,null,null),
      ('horas_sueno','number',null,null,null),
      ('antecedentes_patologicos','string',null,null,null),
      ('antecedentes_quirurgicos','string',null,null,null),
      ('medicacion_actual','string',null,null,null),
      ('alergias',null,'public.antecedente_alergia',array['sustancia','reaccion','gravedad','observacion'],null),
      ('sustancias',null,'public.antecedente_sustancia',array['tipo_sustancia','nombre_sustancia','frecuencia','observacion'],'cantidad'),
      ('alimentarios',null,'public.antecedente_alimentario',array['tipo_habito','frecuencia','observacion'],null),
      ('hospitalizaciones',null,'public.antecedente_hospitalizacion',array['motivo','centro','observacion','fecha_inicio','fecha_fin'],null)
  ), observations as (
    select f.field,r.reference,r.occurred,
      observed.retired,observed.value,items.rows,
      case when not observed.retired then
        case when f.child_table is not null then items.comparison
          when observed.value is not null then r.payload->f.field end
      end comparison
    from records r cross join fields f
    cross join lateral (
      select coalesce(jsonb_typeof(r.payload->'campos_retirados')='array'
        and (r.payload->'campos_retirados') ? f.field,false) retired,
        case when jsonb_typeof(r.payload->f.field)=f.value_type
          then nullif(r.payload->>f.field,'') end value
    ) observed
    -- A source row with no displayable fields still supersedes the old group.
    left join lateral (
      select jsonb_agg(item.display || case when item.quantity is not null
        then jsonb_build_object(f.numeric_field,item.quantity #>> '{}') else '{}'::jsonb end
        order by length(item.source_key),item.source_key) rows,
        -- Sorting the projected objects retains duplicate counts and ignores entry order.
        jsonb_agg(comparable.value order by comparable.value) comparison
      from (
        select child.source_key,clinic_cutover.archive_text_fields(child.payload,f.text_fields) display,
          case when jsonb_typeof(child.payload->f.numeric_field)='number' then child.payload->f.numeric_field end quantity
        from clinic_cutover.records child where child.org_id=r.org_id and child.snapshot_id=r.snapshot_id
          and child.source_table=f.child_table and child.payload->>'id_antecedente'=r.source_key
      ) item
      cross join lateral (select item.display || case when item.quantity is not null
        then jsonb_build_object(f.numeric_field,item.quantity) else '{}'::jsonb end value) comparable
    ) items on f.child_table is not null
    -- The source has at most one antecedent record per consultation.
    where not exists(select from records where matches<>1)
      and (observed.retired or observed.value is not null or items.rows is not null)
  ), effective as materialized (
    select distinct on (field) field,reference,comparison,
      jsonb_build_object('field',field,'reference',reference,'retired',retired,
        'value',case when not retired then value end,'rows',case when not retired then rows end) entry
    from observations
    order by field,occurred desc nulls last,length(reference) desc,reference desc
  ), previous as (
    select distinct on (field) field,comparison,
      jsonb_build_object('field',field,'reference',reference,'retired',retired,
        'value',case when not retired then value end,'rows',case when not retired then rows end) entry
    from observations where entry_kind='consultation' and reference<>entry_ref
    order by field,occurred desc nulls last,length(reference) desc,reference desc
  ), changes as (
    select e.field,p.entry previous
    from effective e left join previous p using(field)
    where entry_kind='consultation' and e.reference=entry_ref
      and e.comparison is distinct from p.comparison
  ), exams as materialized (
    select v.*,e.payload,count(*) over (partition by kind,reference) matches
    from visits v join clinic_cutover.records e on e.org_id=v.org_id and e.snapshot_id=v.snapshot_id
      and e.source_table='public.examen_fisico'
      and ((v.kind=0 and e.payload->>'id_consulta'=v.reference and e.payload->>'id_control' is null)
        or (v.kind=1 and e.payload->>'id_control'=v.reference and e.payload->>'id_consulta' is null))
  ), latest_measurements as (
    select distinct on (f.key) f.key,f.value,e.kind,e.reference,e.occurred
    from exams e cross join lateral jsonb_each_text(clinic_cutover.archived_measurements(e.payload)) f
    where f.value<>'' and not exists(select from exams where matches<>1)
    order by f.key,e.occurred desc nulls last,e.kind desc,length(e.reference) desc,e.reference desc
  )
  select s.payload || jsonb_build_object(
    'antecedents',coalesce((select jsonb_agg(e.entry order by e.field) from effective e),'[]'::jsonb),
    'antecedentChanges',coalesce((select jsonb_agg(c.field order by c.field) from changes c),'[]'::jsonb),
    'priorAntecedents',coalesce((select jsonb_agg(c.previous order by c.field)
      from changes c where c.previous is not null),'[]'::jsonb),
    'firstConsultation',entry_kind='consultation' and (select count(*)=1 from visits where kind=0),
    'latestMeasurements',coalesce((select jsonb_object_agg(m.key,jsonb_build_object(
      'value',m.value,'kind',case when m.kind=0 then 'consultation' else 'control' end,
      'reference',m.reference,'at',m.occurred)) from latest_measurements m),'{}'::jsonb)
  )
  from selected s
$$;
revoke all on function public.clinic_archived_encounter_with_history(uuid,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.clinic_archived_encounter_with_history(uuid,uuid,text,text) to app_ledger;
