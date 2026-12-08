-- REVIEW ONLY. Not in the migration runner and not executed by this dispatch.
-- TODO(handoff): activate this expand migration with the seed-contract changes
-- and native RLS/CAS qualification after approval, per meta spec 164.
create table public.custom_pages (
  org_id text not null,
  id uuid not null default gen_random_uuid(),
  created_by uuid,
  title text not null check (length(title) between 1 and 80),
  revision integer not null default 1 check (revision between 1 and 2147483646),
  document jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, id),
  check (jsonb_typeof(document) = 'object')
);

alter table public.custom_pages enable row level security;
alter table public.custom_pages force row level security;
grant select, insert on public.custom_pages to app_ledger;
grant update (document, revision, updated_at) on public.custom_pages to app_ledger;
create policy custom_pages_org_scope on public.custom_pages
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
