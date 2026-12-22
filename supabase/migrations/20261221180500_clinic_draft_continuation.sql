-- Continuation is an additional verified designation on the original grant.
-- An assigned reviewer alone may still only see the preview.
alter table clinic_cutover.draft_review_grants add column may_continue boolean not null default false;
alter table public.clinic_workflow_cases
  add column legacy_snapshot uuid,
  add column legacy_draft_key text,
  add constraint clinic_workflow_legacy_pair check((legacy_snapshot is null)=(legacy_draft_key is null)),
  add constraint clinic_workflow_legacy_snapshot foreign key(org_id,legacy_snapshot)
    references clinic_cutover.snapshots(org_id,id);
create unique index clinic_workflow_legacy_once on public.clinic_workflow_cases(org_id,legacy_snapshot,legacy_draft_key)
  where legacy_snapshot is not null;

-- Refuse ambiguous, missing, retired or manually inferred patient associations.
-- Match only the established imported contact marker on this organization.
create function clinic_cutover.draft_resume_candidates(owner_scope uuid)
returns table(org_id uuid, actor uuid, snapshot uuid, archived_at timestamptz, draft_key text,
  source_version text, contact_id uuid, reason text, history text, examination text, diagnosis text)
language sql stable set search_path=pg_catalog,public as $$
  select g.org_id,g.profile_id,g.snapshot_id,s.source_cutoff,g.source_key,d.source_version,c.id,
    left(coalesce(r.payload#>>'{contenido,consulta_clinica,motivo_consulta}',''),4000),
    left(coalesce(r.payload#>>'{contenido,antecedente_clinico,antecedentes_patologicos}',''),4000),
    left(coalesce(r.payload#>>'{contenido,examen_fisico,examen_preferencial}',''),4000),
    left(coalesce((select string_agg(item->>'descripcion',E'\n' order by position)
      from jsonb_array_elements(case when jsonb_typeof(r.payload#>'{contenido,diagnostico}')='array'
        then r.payload#>'{contenido,diagnostico}' else '[]'::jsonb end) with ordinality diagnosis(item,position)),''),4000)
  from clinic_cutover.draft_review_grants g
  join public.clinic_workflow_staff staff on staff.org_id=g.org_id and staff.profile_id=g.profile_id
    and (staff.role='doctor' or (staff.role='cosmetologist' and staff.initial_cosmetology))
  join clinic_cutover.snapshots s on s.org_id=g.org_id and s.id=g.snapshot_id
  join clinic_cutover.records r on r.org_id=g.org_id and r.snapshot_id=g.snapshot_id and r.source_table=g.source_table and r.source_key=g.source_key
  join clinic_cutover.draft_index d on d.org_id=g.org_id and d.snapshot_id=g.snapshot_id and d.source_key=g.source_key
  join public.crm_contacts c on c.org_id=g.org_id::text and c.deleted_at is null
    and c.custom_fields#>>'{_import,source}'='bp' and c.custom_fields#>>'{_import,table}'='paciente'
    and c.custom_fields#>>'{_import,id}'=d.source_patient and (owner_scope is null or c.owner_id=owner_scope)
  where g.profile_id::text=current_setting('app.current_profile_id',true) and public.clinic_runtime_admitted(g.org_id)
    and g.may_continue and d.source_version is not null
    and not exists(select from clinic_cutover.snapshots newer where newer.org_id=g.org_id and newer.source_cutoff>s.source_cutoff)
    and (select count(*) from public.crm_contacts x where x.org_id=c.org_id and x.deleted_at is null
      and x.custom_fields#>>'{_import,source}'='bp' and x.custom_fields#>>'{_import,table}'='paciente'
      and x.custom_fields#>>'{_import,id}'=d.source_patient)=1
$$;
revoke all on function clinic_cutover.draft_resume_candidates(uuid) from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_resumable_drafts(owner_scope uuid)
returns table(draft_ref text, snapshot_at timestamptz)
language sql stable security definer set search_path=pg_catalog,public as $$
  select d.draft_key,d.archived_at from clinic_cutover.draft_resume_candidates(owner_scope) d
$$;
revoke all on function public.clinic_resumable_drafts(uuid) from public,anon,authenticated,service_role,app_ledger;
grant execute on function public.clinic_resumable_drafts(uuid) to app_ledger;

create function public.clinic_resume_draft(target text, archived_at timestamptz, owner_scope uuid)
returns uuid language plpgsql volatile security definer set search_path=pg_catalog,public as $$
declare
  draft record;
  case_id uuid;
begin
  select * into draft from clinic_cutover.draft_resume_candidates(owner_scope) d
    where d.draft_key=target and d.archived_at=clinic_resume_draft.archived_at;
  if not found then return null; end if;
  insert into public.clinic_workflow_cases(org_id,id,domain,contact_id,creator,revision,body,legacy_snapshot,legacy_draft_key)
    values(draft.org_id,gen_random_uuid(),'clinical',draft.contact_id,draft.actor,0,
      jsonb_build_object('consultation',null,'controls','[]'::jsonb,'corrections','[]'::jsonb,
        'carriedDraft',jsonb_build_object('sourceVersion',draft.source_version,'reason',draft.reason,
          'history',draft.history,'examination',draft.examination,'diagnosis',draft.diagnosis)),
      draft.snapshot,draft.draft_key) on conflict do nothing;
  select w.id into case_id from public.clinic_workflow_cases w
    where w.org_id=draft.org_id and w.legacy_snapshot=draft.snapshot and w.legacy_draft_key=draft.draft_key
      and w.creator=draft.actor and w.contact_id=draft.contact_id;
  return case_id;
end
$$;
revoke all on function public.clinic_resume_draft(text,timestamptz,uuid) from public,anon,authenticated,service_role,app_ledger;
grant execute on function public.clinic_resume_draft(text,timestamptz,uuid) to app_ledger;
