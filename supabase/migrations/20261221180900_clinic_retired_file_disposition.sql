-- The inventory can preserve the original clinical identity of a retired
-- patient's PDF without creating an access path, even after CRM restoration.
alter table clinic_cutover.legacy_clinical_files add column retained_at timestamptz;

create or replace function public.legacy_clinical_file_contact(org text, file_key text)
returns uuid language sql stable security definer set search_path=pg_catalog,public as $$
  select f.contact_id from clinic_cutover.legacy_clinical_files f
  join clinic_cutover.legacy_file_grants g on g.org_id=f.org_id and g.file_id=f.file_id
  join public.clinic_workflow_staff s on s.org_id=g.org_id and s.profile_id=g.profile_id
  join public.crm_contacts c on c.org_id=f.org_id::text and c.id=f.contact_id
  where f.org_id::text=org and org=current_setting('app.current_org_id',true) and f.file_id=file_key
    and f.retained_at is null
    and s.profile_id::text=current_setting('app.current_profile_id',true)
    and s.role in ('doctor','cosmetologist','obstetrician') and c.deleted_at is null
    and public.clinic_runtime_admitted(f.org_id)
    and exists(select from public.attachment_links link where link.org_id=org and link.file_id=file_key
      and link.object_type='crm_contact' and link.object_id=f.contact_id)
$$;

-- A first-time retired disposition requires the original importer receipt,
-- exact PDF and ledger identity, and the original live or hidden attachment
-- link. A conflicting import receipt must go to manual investigation.
create view clinic_cutover.legacy_retired_file_evidence with (security_invoker=true) as
with receipts as (
  select distinct a.org_id::text org_id,entry->>'new' file_id,a.ref_id contact_id,a.actor_name
  from public.doc_audit_log a
  cross join lateral jsonb_array_elements(case when jsonb_typeof(a.changes)='array'
    then a.changes else '[]' end) entry
  where a.org_id::text='613e6475-7c2f-4382-8fe1-b4586f9ee44f'
    and a.ref_type='crm_contact' and a.op='attachment.link'
    and a.actor_name like 'Importación app clínica BP (copia %'
    and entry->>'field'='fileId'
)
select distinct f.tenant_id org_id,f.id file_id,r.contact_id
from receipts r
join public.files f on f.tenant_id::text=r.org_id and f.id=r.file_id
join public.crm_contacts c on c.org_id=r.org_id and c.id=r.contact_id and c.deleted_at is not null
join public.attachment_file_state s on s.org_id=r.org_id and s.file_id=r.file_id
  and s.file_key=f.b2_file_key and s.state='active' and 'crm'=any(s.access_modules)
cross join lateral regexp_match(f.file_name,
  '^Historia clínica - copia app BP ([0-9]{4})-([0-9]{2})-([0-9]{2})[.]pdf$') stamp
where f.category='attachment' and f.content_type='application/pdf'
  and f.b2_file_key=r.org_id||'/attachments/'||f.id||'/'||f.file_name
  and r.actor_name='Importación app clínica BP (copia '||stamp[3]||'/'||stamp[2]||'/'||stamp[1]||')'
  and not exists(select from receipts conflict where conflict.file_id=r.file_id
    and conflict.contact_id is distinct from r.contact_id)
  and (exists(select from public.attachment_links l where l.org_id=r.org_id and l.file_id=r.file_id
    and l.object_type='crm_contact' and l.object_id=r.contact_id)
  or exists(select from public.attachment_trash t where t.org_id=r.org_id and t.file_id=r.file_id
    and t.object_type='crm_contact' and t.object_id=r.contact_id));

revoke all on clinic_cutover.legacy_retired_file_evidence
  from public,anon,authenticated,service_role,app_ledger;
