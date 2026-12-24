-- A historical importer receipt is enough to hold an ambiguous file, but
-- ambiguous evidence must never pick a patient or issue a file grant.
create table clinic_cutover.legacy_file_holds (
  org_id uuid not null,
  file_id text not null,
  primary key(org_id,file_id)
);
create table clinic_cutover.legacy_file_inventory_receipts (
  org_id uuid not null references public.organizations(id),
  manifest_digest text not null check (manifest_digest ~ '^[0-9a-f]{64}$'),
  operator_id uuid not null references public.profiles(id),
  approval_ref text not null,
  inventory_ref text not null,
  decisions jsonb not null check (jsonb_typeof(decisions)='array'),
  recorded_at timestamptz not null default now(),
  primary key(org_id,manifest_digest)
);
alter table clinic_cutover.legacy_file_holds enable row level security;
alter table clinic_cutover.legacy_file_holds force row level security;
alter table clinic_cutover.legacy_file_inventory_receipts enable row level security;
alter table clinic_cutover.legacy_file_inventory_receipts force row level security;
revoke all on clinic_cutover.legacy_file_holds,clinic_cutover.legacy_file_inventory_receipts
  from public,anon,authenticated,service_role,app_ledger;

insert into clinic_cutover.legacy_file_holds(org_id,file_id)
select distinct f.tenant_id,f.id from public.doc_audit_log audit
cross join lateral jsonb_array_elements(
  case when jsonb_typeof(audit.changes)='array' then audit.changes else '[]' end
) entry
join public.files f on f.id=entry->>'new' and f.tenant_id::text=audit.org_id::text
where audit.org_id::text='613e6475-7c2f-4382-8fe1-b4586f9ee44f'
  and audit.ref_type='crm_contact' and audit.op='attachment.link' and entry->>'field'='fileId'
  and audit.actor_name like 'Importación app clínica BP (copia %'
  and not exists(select from clinic_cutover.legacy_clinical_files file
    where file.org_id=f.tenant_id and file.file_id=f.id);

-- RLS and the delivery selector treat held files as protected too. A held
-- file has no grant-resolving contact until evidence establishes the link.
create or replace function clinic_cutover.is_legacy_clinical_file(org text, file_key text)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
  select org='613e6475-7c2f-4382-8fe1-b4586f9ee44f'
    and (exists(select from clinic_cutover.legacy_clinical_files f where f.org_id::text=org and f.file_id=file_key)
      or exists(select from clinic_cutover.legacy_file_holds h where h.org_id::text=org and h.file_id=file_key))
$$;

-- A filename match is useful to reconcile inventory. It supplies no access
-- decision on its own, since an unrelated PDF can have the same name.
create view clinic_cutover.legacy_file_candidates with (security_invoker=true) as
select f.tenant_id org_id,f.id,f.b2_file_key,f.size_bytes,
  registered.contact_id registered_contact,hold.file_id is not null held
from public.files f
left join clinic_cutover.legacy_clinical_files registered on registered.org_id=f.tenant_id and registered.file_id=f.id
left join clinic_cutover.legacy_file_holds hold on hold.org_id=f.tenant_id and hold.file_id=f.id
where f.tenant_id='613e6475-7c2f-4382-8fe1-b4586f9ee44f'
  and (registered.file_id is not null or hold.file_id is not null
    or f.file_name ~ '^Historia clínica - copia app BP [0-9]{4}-[0-9]{2}-[0-9]{2}[.]pdf$');
revoke all on clinic_cutover.legacy_file_candidates from public,anon,authenticated,service_role,app_ledger;

-- The operator must reconcile the prior inventory before admission. Runtime
-- and per-file grants stay separately controlled and may still be revoked.
create or replace function public.clinic_runtime_admitted(tenant uuid)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
  select tenant::text=current_setting('app.current_org_id',true)
    and nullif(current_setting('app.simulation_role_key',true),'') is null
    and exists(select from clinic_cutover.runtime_enablement e
      join public.organization_members m on m.organization_id=e.org_id
      join public.organizations o on o.id=e.org_id and o.kind='business' and o.status='active'
      where e.enabled and e.attachment_acl_reviewed and e.org_id=tenant
        and m.profile_id::text=current_setting('app.current_profile_id',true))
    and (tenant<>'613e6475-7c2f-4382-8fe1-b4586f9ee44f'
      or (exists(select from clinic_cutover.legacy_file_inventory_receipts r where r.org_id=tenant)
        and not exists(select from clinic_cutover.legacy_file_holds h where h.org_id=tenant)))
$$;
