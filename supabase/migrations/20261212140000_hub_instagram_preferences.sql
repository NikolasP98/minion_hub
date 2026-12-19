-- Spec 202 slice 1. Only the cohort provisioner can insert or delete a row.
-- A pre-provisioned revision-zero row gives the first Off the same lock as On.
create table public.hub_instagram_preferences (
  org_id text primary key,
  enabled boolean not null default true,
  revision integer not null default 0 check (revision >= 0),
  updated_at timestamptz not null default now(),
  receipt_id text not null check (length(btrim(receipt_id)) > 0),
  hub_artifact text not null check (length(btrim(hub_artifact)) > 0),
  worker_artifact text not null check (length(btrim(worker_artifact)) > 0),
  qualified_until timestamptz not null
);

alter table public.hub_instagram_preferences enable row level security;
alter table public.hub_instagram_preferences force row level security;

revoke all on public.hub_instagram_preferences from public, anon, authenticated, service_role;
grant select, update (enabled, revision, updated_at)
  on public.hub_instagram_preferences to app_ledger;

create policy hub_instagram_preferences_org_guc on public.hub_instagram_preferences
  for all to app_ledger
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
