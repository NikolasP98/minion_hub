-- Reviewed operators enable the rehearsal for an individual organization.
-- Publishing historical allocations remains a separate, receipt-bound operation.
create table clinic_cutover.runtime_enablement (
  org_id uuid primary key references public.organizations(id),
  enabled boolean not null default false,
  attachment_acl_reviewed boolean not null default false,
  approval_ref text not null check (length(btrim(approval_ref)) between 1 and 160)
);
alter table clinic_cutover.runtime_enablement enable row level security;
alter table clinic_cutover.runtime_enablement force row level security;
revoke all on clinic_cutover.runtime_enablement from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_runtime_admitted(tenant uuid)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
  select tenant::text=current_setting('app.current_org_id',true)
    and nullif(current_setting('app.simulation_role_key',true),'') is null
    and exists(select 1 from clinic_cutover.runtime_enablement e
      join public.organization_members m on m.organization_id=e.org_id
      join public.organizations o on o.id=e.org_id and o.kind='business' and o.status='active'
      where e.enabled and e.attachment_acl_reviewed and e.org_id=tenant and m.profile_id::text=current_setting('app.current_profile_id',true))
$$;
revoke all on function public.clinic_runtime_admitted(uuid) from public,anon,authenticated,service_role,app_ledger;
grant execute on function public.clinic_runtime_admitted(uuid) to app_ledger;
