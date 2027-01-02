-- Observation confirmation does not create a checkpoint or stock adjustment.
create table public.stk_count_schedules (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  warehouse_id uuid not null,
  name text not null check (length(name) between 1 and 120),
  item_ids jsonb not null check (jsonb_typeof(item_ids)='array' and jsonb_array_length(item_ids) between 1 and 100),
  interval_days integer not null check (interval_days between 1 and 366),
  next_due_at timestamptz not null,
  alert_capability text not null default 'stock:edit' check (alert_capability in ('stock:edit','stock:manage')),
  enabled boolean not null default true,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique(org_id,id),
  foreign key(org_id,warehouse_id) references public.stk_warehouses(org_id,id)
);
create index stk_count_schedules_due on public.stk_count_schedules(org_id,next_due_at,id) where enabled;
create table public.stk_count_occurrences (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  schedule_id uuid not null,
  warehouse_id uuid not null,
  due_at timestamptz not null,
  opened_at timestamptz not null default now(),
  lines jsonb not null check (jsonb_typeof(lines)='array' and jsonb_array_length(lines) between 1 and 100),
  alert_capability text not null check (alert_capability in ('stock:edit','stock:manage')),
  revision integer not null default 1 check (revision > 0),
  observed_at timestamptz,
  confirmed_at timestamptz,
  confirmed_by uuid,
  unique(org_id,id),
  unique(org_id,schedule_id,due_at),
  foreign key(org_id,schedule_id) references public.stk_count_schedules(org_id,id),
  foreign key(org_id,warehouse_id) references public.stk_warehouses(org_id,id),
  check ((confirmed_at is null and confirmed_by is null) or (confirmed_at is not null and confirmed_by is not null and observed_at is not null))
);
create unique index stk_count_occurrences_one_open on public.stk_count_occurrences(org_id,schedule_id) where confirmed_at is null;
create index stk_count_occurrences_open on public.stk_count_occurrences(org_id,due_at,id) where confirmed_at is null;
create function public.stk_count_observation_immutable() returns trigger language plpgsql set search_path=pg_catalog,public as $$
begin
  if TG_OP='DELETE' or OLD.confirmed_at is not null then
    raise exception 'confirmed_count_immutable' using errcode='23514';
  end if;
  if NEW.org_id<>OLD.org_id or NEW.id<>OLD.id or NEW.schedule_id<>OLD.schedule_id or NEW.warehouse_id<>OLD.warehouse_id or NEW.due_at<>OLD.due_at or NEW.opened_at<>OLD.opened_at or NEW.alert_capability<>OLD.alert_capability then
    raise exception 'count_identity_immutable' using errcode='23514';
  end if;
  return NEW;
end $$;
create trigger stk_count_observation_immutable before update or delete on public.stk_count_occurrences for each row execute function public.stk_count_observation_immutable();
alter table public.stk_count_schedules enable row level security;
alter table public.stk_count_schedules force row level security;
alter table public.stk_count_occurrences enable row level security;
alter table public.stk_count_occurrences force row level security;
create policy stk_count_schedules_org on public.stk_count_schedules to app_ledger using (org_id=current_setting('app.current_org_id',true)) with check (org_id=current_setting('app.current_org_id',true));
create policy stk_count_occurrences_org on public.stk_count_occurrences to app_ledger using (org_id=current_setting('app.current_org_id',true)) with check (org_id=current_setting('app.current_org_id',true));
grant select,insert,update on public.stk_count_schedules,public.stk_count_occurrences to app_ledger;
