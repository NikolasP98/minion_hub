-- REVIEW ONLY. Not in the migration runner. Apply only in disposable QA.
-- TODO(handoff): move to the expand runner and pair with the durable seed
-- contract only after activation approval, per meta spec 164.
create table public.custom_pages (
  org_id text not null,
  id uuid not null default gen_random_uuid(),
  created_by uuid,
  title text not null check (length(title) between 1 and 80),
  revision integer not null default 1 check (revision between 1 and 2147483646),
  document jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- A stored URL must not resolve to another org's page after a tenant switch.
  primary key (id),
  check (jsonb_typeof(document) = 'object')
);

create index custom_pages_org_created_idx on public.custom_pages (org_id, created_at desc, id);
alter table public.custom_pages enable row level security;
alter table public.custom_pages force row level security;
-- Supabase defaults can grant new public tables to API-facing roles.
revoke all on public.custom_pages from public, anon, authenticated, service_role, app_ledger;
grant select, insert on public.custom_pages to app_ledger;
grant update (document, revision, updated_at) on public.custom_pages to app_ledger;
create policy custom_pages_org_scope on public.custom_pages
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
