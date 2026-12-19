-- Spec 202. Keep the org/kind queue and its lease. Scoped workers commit a
-- cursor and completion watermark per exact binding, independent of job history.
create table public.meta_sync_target_progress (
  org_id text not null,
  kind text not null check (kind in ('posts', 'ads', 'messages', 'messages_tail')),
  target_key text not null,
  job_id uuid not null,
  window_since date not null,
  binding_version text not null,
  cursor text,
  policy_revision integer check (policy_revision >= 0),
  retry_pending boolean not null default false,
  attempted_at timestamptz not null,
  advanced_at timestamptz,
  completed_at timestamptz,
  completed_revision integer check (completed_revision >= 0),
  primary key (org_id, kind, target_key)
);

alter table public.meta_sync_target_progress enable row level security;
alter table public.meta_sync_target_progress force row level security;
revoke all on public.meta_sync_target_progress from public, anon, authenticated, service_role;
grant select, insert, update on public.meta_sync_target_progress to app_ledger;
create policy meta_sync_target_progress_org_guc on public.meta_sync_target_progress
  for all to app_ledger
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
