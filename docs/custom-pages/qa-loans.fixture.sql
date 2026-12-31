-- Local DEV test adapter only. Run after the Spec 164 review-only DDL.
-- This schema is intentionally outside the Hub migration runner.
do $$
begin
  if current_database() <> 'loans_pack_qa' then
    raise exception 'Loans fixture requires the dedicated local QA database';
  end if;
end $$;

create schema loans_fixture;
revoke all on schema loans_fixture from public;
grant usage on schema loans_fixture to app_ledger;

create table loans_fixture.installs (
  org_id text not null,
  module_id text not null check (module_id = 'qa-loans'),
  page_id uuid not null references public.custom_pages(id),
  nav_id text not null check (nav_id ~ '^[a-z0-9]{6}$'),
  visibility text not null check (visibility in ('shown', 'hidden')),
  version text not null,
  digest text not null,
  approved_by uuid not null,
  approved_at timestamptz not null default now(),
  revoked_at timestamptz,
  installed_by uuid not null,
  installed_at timestamptz not null default now(),
  offered_version text,
  offered_digest text check (offered_digest ~ '^[0-9a-f]{64}$'),
  check ((offered_version is null) = (offered_digest is null)),
  primary key (org_id, module_id)
);
revoke all on loans_fixture.installs from public, anon, authenticated, service_role;
grant select on loans_fixture.installs to app_ledger;
grant insert (org_id, module_id, page_id, nav_id, visibility, version, digest, approved_by, installed_by)
  on loans_fixture.installs to app_ledger;
grant update (visibility) on loans_fixture.installs to app_ledger;
alter table loans_fixture.installs enable row level security;
alter table loans_fixture.installs force row level security;
create policy qa_loans_install_scope on loans_fixture.installs
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
