-- Spec 156 P1: app membership for navigation and pages only. Both existing
-- and newly inserted organizations get Clinic and Extras in this slice.
-- Rollback: first deploy the prior Hub code. Leaving these additive objects
-- in place is safe. To remove the data and schema as well, run a new migration:
--   drop trigger if exists organizations_seed_apps on public.organizations;
--   drop function if exists public.org_apps_seed();
--   drop table if exists public.org_apps;

create table if not exists public.org_apps (
  org_id   uuid not null references public.organizations(id) on delete cascade,
  app      text not null,
  added_by uuid,
  added_at timestamptz not null default now(),
  primary key (org_id, app)
);

alter table public.org_apps enable row level security;
alter table public.org_apps force row level security;
revoke all on public.org_apps from public, anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'org_apps' and policyname = 'org_apps_org_guc_select') then
    create policy org_apps_org_guc_select on public.org_apps for select
      using (org_id::text = current_setting('app.current_org_id', true));
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'org_apps' and policyname = 'org_apps_org_guc_insert') then
    create policy org_apps_org_guc_insert on public.org_apps for insert
      with check (org_id::text = current_setting('app.current_org_id', true));
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'org_apps' and policyname = 'org_apps_org_guc_delete') then
    create policy org_apps_org_guc_delete on public.org_apps for delete
      using (org_id::text = current_setting('app.current_org_id', true));
  end if;
end $$;
grant select, insert, delete on public.org_apps to app_ledger;

create or replace function public.org_apps_seed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare previous_org text := current_setting('app.current_org_id', true);
begin
  -- The definer can be a non-bypass table owner. FORCE RLS still applies to it.
  perform set_config('app.current_org_id', new.id::text, true);
  insert into public.org_apps (org_id, app) values (new.id, 'clinic'), (new.id, 'extras')
    on conflict do nothing;
  perform set_config('app.current_org_id', coalesce(previous_org, ''), true);
  return new;
end;
$$;
revoke all on function public.org_apps_seed() from public, anon, authenticated;

create or replace trigger organizations_seed_apps
  after insert on public.organizations
  for each row execute function public.org_apps_seed();

insert into public.org_apps (org_id, app)
select o.id, a.app from public.organizations o cross join (values ('clinic'), ('extras')) a(app)
on conflict do nothing;
