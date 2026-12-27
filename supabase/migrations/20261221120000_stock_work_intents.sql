-- Expand-only: prospective stock recovery uses the existing bg_jobs runtime.
-- Existing booking, payment, stock and job schemas and conflict arbiters stay valid.
create table public.stock_work_intents (
  org_id text not null,
  source text not null check (source in ('booking','pos')),
  source_id text not null,
  revision uuid not null,
  job_id text not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  state text not null default 'pending' check (state in ('pending','settled','blocked','superseded')),
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, source, source_id)
);
alter table public.stock_work_intents enable row level security;
alter table public.stock_work_intents force row level security;
create policy stock_work_intents_org on public.stock_work_intents to app_ledger
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
revoke all on public.stock_work_intents from public;
grant select, insert, update on public.stock_work_intents to app_ledger;
comment on table public.stock_work_intents is
  'Current prospective stock intent and domain receipt; bg_jobs owns scheduling and fenced execution. No historical backfill.';
