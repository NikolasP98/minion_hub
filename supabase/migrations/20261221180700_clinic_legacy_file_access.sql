-- Classify the prior importer receipts, with no changes to file bytes or links.
create table clinic_cutover.legacy_clinical_files (
  org_id uuid not null,
  file_id text not null,
  contact_id uuid not null,
  primary key(org_id,file_id)
);
create table clinic_cutover.legacy_file_grants (
  org_id uuid not null,
  file_id text not null,
  profile_id uuid not null,
  primary key(org_id,file_id,profile_id),
  foreign key(org_id,file_id) references clinic_cutover.legacy_clinical_files on delete cascade,
  foreign key(org_id,profile_id) references public.clinic_workflow_staff on delete cascade
);
alter table clinic_cutover.legacy_clinical_files enable row level security;
alter table clinic_cutover.legacy_clinical_files force row level security;
alter table clinic_cutover.legacy_file_grants enable row level security;
alter table clinic_cutover.legacy_file_grants force row level security;
revoke all on clinic_cutover.legacy_clinical_files,clinic_cutover.legacy_file_grants
  from public,anon,authenticated,service_role,app_ledger;

create function clinic_cutover.classify_legacy_clinical_file(
  org text, ref text, contact uuid, operation text, changes jsonb, actor text
) returns void language sql set search_path=pg_catalog,public as $$
  insert into clinic_cutover.legacy_clinical_files(org_id,file_id,contact_id)
  select f.tenant_id,f.id,c.id
  from public.files f
  join public.crm_contacts c on c.org_id=org and c.id=contact and c.deleted_at is null
  join lateral jsonb_array_elements(case when jsonb_typeof(changes)='array'
    then changes else '[]' end) entry on entry->>'new'=f.id and entry->>'field'='fileId'
  cross join lateral regexp_match(f.file_name,
    '^Historia clínica - copia app BP ([0-9]{4})-([0-9]{2})-([0-9]{2})[.]pdf$') stamp
  where org='613e6475-7c2f-4382-8fe1-b4586f9ee44f' and f.tenant_id::text=org
    and ref='crm_contact' and operation='attachment.link'
    and f.category='attachment' and f.content_type='application/pdf'
    and f.b2_file_key=org||'/attachments/'||f.id||'/'||f.file_name
    and actor='Importación app clínica BP (copia '||stamp[3]||'/'||stamp[2]||'/'||stamp[1]||')'
    and exists(select from public.attachment_links l where l.org_id=org and l.file_id=f.id
      and l.object_type='crm_contact' and l.object_id=contact)
  for share of c
  on conflict do nothing
$$;
revoke all on function clinic_cutover.classify_legacy_clinical_file(text,text,uuid,text,jsonb,text)
  from public,anon,authenticated,service_role,app_ledger;

with importer_receipts as (
  select a.org_id::text org,a.ref_id contact,a.actor_name actor,entry
  from public.doc_audit_log a
  cross join lateral jsonb_array_elements(case when jsonb_typeof(a.changes)='array'
    then a.changes else '[]' end) entry
  where a.org_id::text='613e6475-7c2f-4382-8fe1-b4586f9ee44f'
    and a.ref_type='crm_contact' and a.op='attachment.link'
    and a.actor_name like 'Importación app clínica BP (copia %'
    and entry->>'field'='fileId'
)
select clinic_cutover.classify_legacy_clinical_file(org,'crm_contact',contact,'attachment.link',
  jsonb_build_array(entry),actor)
from importer_receipts r
where not exists(select from importer_receipts conflict
  where conflict.entry->>'new'=r.entry->>'new' and conflict.contact<>r.contact);

create function clinic_cutover.is_legacy_clinical_file(org text, file_key text)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
  select org='613e6475-7c2f-4382-8fe1-b4586f9ee44f'
    and exists(select from clinic_cutover.legacy_clinical_files f where f.org_id::text=org and f.file_id=file_key)
$$;
-- Stored policies resolve the private helper by OID. Browser roles have
-- EXECUTE for RLS evaluation but have no schema USAGE to call it directly.
revoke all on function clinic_cutover.is_legacy_clinical_file(text,text) from public,service_role;
grant execute on function clinic_cutover.is_legacy_clinical_file(text,text) to app_ledger,anon,authenticated;

create function public.is_legacy_clinical_file(org text, file_key text)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
  select org=current_setting('app.current_org_id',true)
    and clinic_cutover.is_legacy_clinical_file(org,file_key)
$$;

create function public.legacy_clinical_file_contact(org text, file_key text)
returns uuid language sql stable security definer set search_path=pg_catalog,public as $$
  select f.contact_id from clinic_cutover.legacy_clinical_files f
  join clinic_cutover.legacy_file_grants g on g.org_id=f.org_id and g.file_id=f.file_id
  join public.clinic_workflow_staff s on s.org_id=g.org_id and s.profile_id=g.profile_id
  join public.crm_contacts c on c.org_id=f.org_id::text and c.id=f.contact_id
  where f.org_id::text=org and org=current_setting('app.current_org_id',true) and f.file_id=file_key
    and s.profile_id::text=current_setting('app.current_profile_id',true)
    and s.role in ('doctor','cosmetologist','obstetrician') and c.deleted_at is null
    and public.clinic_runtime_admitted(f.org_id)
    and exists(select from public.attachment_links link where link.org_id=org and link.file_id=file_key
      and link.object_type='crm_contact' and link.object_id=f.contact_id)
$$;
revoke all on function public.is_legacy_clinical_file(text,text),public.legacy_clinical_file_contact(text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.is_legacy_clinical_file(text,text),public.legacy_clinical_file_contact(text,text)
  to app_ledger;

create policy legacy_clinical_file_read on public.files as restrictive for select to app_ledger
  using (not clinic_cutover.is_legacy_clinical_file(tenant_id::text,id)
    or public.legacy_clinical_file_contact(tenant_id::text,id) is not null);
create policy legacy_clinical_file_delete on public.files as restrictive for delete to app_ledger
  using (not clinic_cutover.is_legacy_clinical_file(tenant_id::text,id));
create policy legacy_clinical_link_read on public.attachment_links as restrictive for select to app_ledger
  using (not clinic_cutover.is_legacy_clinical_file(org_id,file_id)
    or (object_type='crm_contact' and object_id=public.legacy_clinical_file_contact(org_id,file_id)));
create policy legacy_clinical_link_create on public.attachment_links as restrictive for insert to app_ledger
  with check (not clinic_cutover.is_legacy_clinical_file(org_id,file_id));
create policy legacy_clinical_link_delete on public.attachment_links as restrictive for delete to app_ledger
  using (not clinic_cutover.is_legacy_clinical_file(org_id,file_id));
create policy legacy_clinical_link_update on public.attachment_links as restrictive for update to app_ledger
  using (not clinic_cutover.is_legacy_clinical_file(org_id,file_id))
  with check (not clinic_cutover.is_legacy_clinical_file(org_id,file_id));
create policy legacy_clinical_trash_read on public.attachment_trash as restrictive for select to app_ledger
  using (not clinic_cutover.is_legacy_clinical_file(org_id,file_id));
create policy legacy_clinical_state_read on public.attachment_file_state as restrictive for select to app_ledger
  using (not clinic_cutover.is_legacy_clinical_file(org_id,file_id)
    or public.legacy_clinical_file_contact(org_id,file_id) is not null);

create policy legacy_clinical_file_browser_api on public.files as restrictive for all to anon,authenticated
  using (not clinic_cutover.is_legacy_clinical_file(tenant_id::text,id))
  with check (not clinic_cutover.is_legacy_clinical_file(tenant_id::text,id));
create policy legacy_clinical_link_browser_api on public.attachment_links as restrictive for all to anon,authenticated
  using (not clinic_cutover.is_legacy_clinical_file(org_id,file_id))
  with check (not clinic_cutover.is_legacy_clinical_file(org_id,file_id));
create policy legacy_clinical_state_browser_api on public.attachment_file_state as restrictive for all to anon,authenticated
  using (not clinic_cutover.is_legacy_clinical_file(org_id,file_id))
  with check (not clinic_cutover.is_legacy_clinical_file(org_id,file_id));
create policy legacy_clinical_trash_browser_api on public.attachment_trash as restrictive for all to anon,authenticated
  using (not clinic_cutover.is_legacy_clinical_file(org_id,file_id))
  with check (not clinic_cutover.is_legacy_clinical_file(org_id,file_id));

-- Quota counts stored bytes independently of a profile's document grants.
create function public.clinic_file_upload_fits(org uuid, incoming bigint, ceiling bigint)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
  select org::text='613e6475-7c2f-4382-8fe1-b4586f9ee44f' and org::text=current_setting('app.current_org_id',true)
    and incoming>=0 and ceiling>=0
    and (select coalesce(sum(f.size_bytes),0) from public.files f where f.tenant_id=org)+incoming<=ceiling
$$;
revoke all on function public.clinic_file_upload_fits(uuid,bigint,bigint) from public,anon,authenticated,service_role;
grant execute on function public.clinic_file_upload_fits(uuid,bigint,bigint) to app_ledger;
