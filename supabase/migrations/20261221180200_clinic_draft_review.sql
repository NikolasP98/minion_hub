-- Roster verification and designation are explicit operator actions. There is
-- no default reader for a private draft, even when the organization has an owner.
create table clinic_cutover.draft_review_grants (
  org_id uuid not null,
  profile_id uuid not null,
  snapshot_id uuid not null,
  source_key text not null,
  source_table text generated always as ('public.consulta_borrador') stored,
  primary key (org_id,profile_id,snapshot_id,source_key),
  foreign key (org_id,profile_id) references public.organization_members(organization_id,profile_id) on delete cascade,
  foreign key (org_id,snapshot_id,source_table,source_key)
    references clinic_cutover.records(org_id,snapshot_id,source_table,source_key) on delete cascade
);
alter table clinic_cutover.draft_review_grants enable row level security;
alter table clinic_cutover.draft_review_grants force row level security;
revoke all on clinic_cutover.draft_review_grants from public, anon, authenticated, service_role, app_ledger;

-- The viewer receives a bounded projection of explicitly assigned drafts. No
-- document number, owner key, request payload or raw clinical JSON leaves the archive.
create function public.clinic_assigned_drafts()
returns table (draft_ref text, snapshot_at timestamptz, source_version text, matched_patient boolean,
  reason text, diagnosis_count integer)
language sql stable security definer set search_path = pg_catalog, public as $$
  select d.source_key,s.source_cutoff,d.source_version,d.source_patient is not null,
    left(nullif(r.payload->'contenido'->'consulta_clinica'->>'motivo_consulta',''), 500),
    case when jsonb_typeof(r.payload->'contenido'->'diagnostico')='array'
      then jsonb_array_length(r.payload->'contenido'->'diagnostico') else 0 end
  from clinic_cutover.draft_review_grants g
  join public.organization_members m on m.organization_id=g.org_id and m.profile_id=g.profile_id
  join clinic_cutover.snapshots s on s.org_id=g.org_id and s.id=g.snapshot_id
  join clinic_cutover.records r on r.org_id=g.org_id and r.snapshot_id=g.snapshot_id and r.source_table=g.source_table and r.source_key=g.source_key
  join clinic_cutover.draft_index d on d.org_id=g.org_id and d.snapshot_id=g.snapshot_id and d.source_key=g.source_key
  where g.org_id::text=current_setting('app.current_org_id',true)
    and public.clinic_runtime_admitted(g.org_id)
    and g.profile_id::text=current_setting('app.current_profile_id',true)
  order by s.source_cutoff desc,d.source_key
  limit 100
$$;
revoke all on function public.clinic_assigned_drafts() from public, anon, authenticated, service_role, app_ledger;
grant execute on function public.clinic_assigned_drafts() to app_ledger;
