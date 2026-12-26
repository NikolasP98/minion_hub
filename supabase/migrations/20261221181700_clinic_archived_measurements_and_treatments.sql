-- Keep documentary measurement precision and text laboratory results.
create function clinic_cutover.archived_measurements(exam jsonb)
returns jsonb language sql immutable set search_path=pg_catalog as $$
  select coalesce(jsonb_object_agg(field.target_key,exam->>field.source_key),'{}'::jsonb)
  from (values
    ('presion_sistolica','systolic','number'),('presion_diastolica','diastolic','number'),
    ('frecuencia_cardiaca','heart_rate','number'),('frecuencia_respiratoria','respiratory_rate','number'),
    ('temperatura','temperature','number'),('peso','weight','number'),('talla','height','number'),
    ('perimetro_abdominal','abdominal','number'),('circuenferencia_cuello','neck','number'),
    ('perimetro_abdominal_alto','upper_abdominal','number'),('perimetro_abdominal_medio','middle_abdominal','number'),
    ('perimetro_abdominal_bajo','lower_abdominal','number'),('circunferencia_miembro','limb','number'),
    ('medida_glande','glans','number'),('glucosa_ayunas','fasting_glucose','string'),
    ('insulina_basal','basal_insulin','string'),('homa_ir','homa_ir','string'),('creatinina','creatinine','string'),
    ('colesterol','cholesterol','string'),('trigliceridos','triglycerides','string'),('hdl','hdl','string'),
    ('ldl','ldl','string'),('tsh','tsh','string'),('t3','t3','string'),('t4_libre','free_t4','string'),
    ('hemoglobina','hemoglobin','string'),('vitamina_b12','vitamin_b12','string'),
    ('prolactina','prolactin','string'),('ferritina','ferritin','string'),('vitamina_d','vitamin_d','string')
  ) field(source_key,target_key,source_type)
  where jsonb_typeof(exam->field.source_key)=field.source_type
    and (field.target_key not in ('systolic','diastolic')
      or (jsonb_typeof(exam->'presion_sistolica')='number' and jsonb_typeof(exam->'presion_diastolica')='number'))
$$;
revoke all on function clinic_cutover.archived_measurements(jsonb) from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_archived_encounter_clinical(visit uuid, owner_scope uuid, entry_kind text, entry_ref text)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  -- The existing detail function establishes current archive authority.
  with detail as materialized (
    select public.clinic_archived_encounter(visit,owner_scope,entry_kind,entry_ref) payload
  ), encounter as materialized (
    select d.payload,s.org_id,s.id snapshot_id,d.payload#>>'{event,consultation}' parent_ref,
      case when entry_kind='consultation' then 'id_consulta' else 'id_control' end visit_column,
      case when entry_kind='consultation' then 'id_control' else 'id_consulta' end other_column
    from detail d join clinic_cutover.snapshots s on s.org_id::text=current_setting('app.current_org_id',true)
      and s.source_cutoff=(d.payload->>'snapshotAt')::timestamptz
  ), plans as materialized (
    select p.org_id,p.snapshot_id,p.source_key,
      p.payload->>e.visit_column=entry_ref and p.payload->>e.other_column is null selected
    from encounter e join clinic_cutover.records p on p.org_id=e.org_id and p.snapshot_id=e.snapshot_id
      and p.source_table='public.plan_trabajo'
    where (p.payload->>'id_consulta'=e.parent_ref and p.payload->>'id_control' is null)
       or (p.payload->>'id_consulta' is null and exists(
            select from clinic_cutover.records c where c.org_id=e.org_id and c.snapshot_id=e.snapshot_id
              and c.source_table='public.control_clinico' and c.source_key=p.payload->>'id_control'
              and c.payload->>'id_consulta'=e.parent_ref))
  ), recommendations as materialized (
    select p.selected,r.source_key reference,
      case when jsonb_typeof(t.payload->'nombre')='string' then t.payload->>'nombre' end label,
      clinic_cutover.archive_text_fields(r.payload,array['estado','observacion','motivo_no_aceptacion']) notes
    from plans p join clinic_cutover.records r on r.org_id=p.org_id and r.snapshot_id=p.snapshot_id
      and r.source_table='public.plan_tratamiento' and r.payload->>'id_plan'=p.source_key
    left join clinic_cutover.records t on t.org_id=r.org_id and t.snapshot_id=r.snapshot_id
      and t.source_table='public.tratamiento' and t.source_key=r.payload->>'id_tratamiento'
  ), performed as (
    select p.source_key reference,r.reference recommendation,r.label,p.payload->>'fecha_hora_realizacion' occurred,
      case when jsonb_typeof(p.payload->'numero_sesion')='number' then p.payload->>'numero_sesion' end session,
      case when jsonb_typeof(p.payload->'observacion')='string' then p.payload->>'observacion' end observation
    from encounter e join clinic_cutover.records p on p.org_id=e.org_id and p.snapshot_id=e.snapshot_id
      and p.source_table='public.tratamiento_realizado'
      and p.payload->>(e.visit_column || '_realizacion')=entry_ref
      and p.payload->>(e.other_column || '_realizacion') is null
    left join recommendations r on p.payload->>'id_plan_tratamiento'=r.reference
      and p.payload->>'id_item_closer' is null
  )
  select e.payload || jsonb_build_object(
    'measurements',coalesce((
      select case when count(*)=1 then (jsonb_agg(clinic_cutover.archived_measurements(x.payload))->0) end
      from clinic_cutover.records x where x.org_id=e.org_id and x.snapshot_id=e.snapshot_id
        and x.source_table='public.examen_fisico'
        and x.payload->>e.visit_column=entry_ref and x.payload->>e.other_column is null
    ),'{}'::jsonb),
    'recommendations',coalesce((select jsonb_agg(
      jsonb_build_object('reference',r.reference,'label',r.label) || r.notes order by length(r.reference),r.reference)
      from recommendations r where r.selected),'[]'::jsonb),
    'performed',coalesce((select jsonb_agg(jsonb_build_object(
        'reference',p.reference,'recommendation',p.recommendation,'label',p.label,'occurred',p.occurred,
        'session',p.session,'observation',p.observation)
      order by case when pg_input_is_valid(p.occurred,'timestamptz') then p.occurred::timestamptz end nulls last,
        length(p.reference),p.reference)
      from performed p),'[]'::jsonb))
  from encounter e
$$;
revoke all on function public.clinic_archived_encounter_clinical(uuid,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.clinic_archived_encounter_clinical(uuid,uuid,text,text) to app_ledger;
