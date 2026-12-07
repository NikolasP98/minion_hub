-- Spec 135 S1. Schema only: never register the historical FACES count here.
alter table public.stk_entries add column physical_at timestamptz;

create unique index stk_items_org_id_uniq on public.stk_items (org_id, id);
create unique index stk_warehouses_org_id_uniq on public.stk_warehouses (org_id, id);
create unique index stk_entry_lines_checkpoint_identity_uniq
  on public.stk_entry_lines (org_id, entry_id, item_id, id);

create table public.stk_counts (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  human_id text not null,
  warehouse_id uuid not null,
  counted_at timestamptz not null,
  status text not null default 'draft',
  note text,
  created_by uuid not null,
  locked_by uuid,
  locked_at timestamptz,
  adjustment_entry_id uuid,
  metadata jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id, warehouse_id),
  unique (org_id, human_id),
  foreign key (org_id, warehouse_id) references public.stk_warehouses (org_id, id),
  foreign key (org_id, adjustment_entry_id) references public.stk_entries (org_id, id),
  check ((status = 'draft' and locked_by is null and locked_at is null and adjustment_entry_id is null)
      or (status = 'locked' and locked_by is not null and locked_at >= counted_at))
);
create index stk_counts_checkpoint_lookup on public.stk_counts (org_id, warehouse_id, counted_at desc, id)
  where status = 'locked';
create unique index stk_counts_adjustment_uniq on public.stk_counts (org_id, adjustment_entry_id)
  where adjustment_entry_id is not null;

create table public.stk_count_lines (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  count_id uuid not null,
  item_id uuid not null,
  warehouse_id uuid not null,
  counted_qty numeric check (counted_qty >= 0 and counted_qty < 'Infinity'::numeric),
  system_qty numeric,
  note text,
  prev_line_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (count_id, item_id),
  unique (org_id, item_id, warehouse_id, id),
  foreign key (org_id, count_id, warehouse_id)
    references public.stk_counts (org_id, id, warehouse_id) on delete cascade,
  foreign key (org_id, item_id) references public.stk_items (org_id, id),
  foreign key (org_id, item_id, warehouse_id, prev_line_id)
    references public.stk_count_lines (org_id, item_id, warehouse_id, id)
);

create table public.stk_checkpoint_skips (
  id bigserial primary key,
  org_id text not null,
  count_line_id uuid not null,
  entry_id uuid not null,
  entry_line_id uuid,
  item_id uuid not null,
  warehouse_id uuid not null,
  qty_delta numeric not null check (qty_delta <> 0 and abs(qty_delta) < 'Infinity'::numeric),
  phase text not null check (phase in ('submit', 'cancel')),
  physical_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (org_id, item_id, warehouse_id, count_line_id)
    references public.stk_count_lines (org_id, item_id, warehouse_id, id),
  foreign key (org_id, entry_id) references public.stk_entries (org_id, id),
  foreign key (org_id, entry_id, item_id, entry_line_id)
    references public.stk_entry_lines (org_id, entry_id, item_id, id)
);
create index stk_checkpoint_skips_entry_idx on public.stk_checkpoint_skips (org_id, entry_id, id);
create index stk_checkpoint_skips_item_idx on public.stk_checkpoint_skips (org_id, item_id, created_at);

create function public.stk_counts_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op <> 'INSERT' and old.status = 'locked' then
    raise exception 'count_locked';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  if new.status = 'locked' then
    if tg_op = 'INSERT' or new.counted_at > now() or new.locked_at is null
        or new.locked_by::text is distinct from current_setting('app.current_profile_id', true)
        or not exists (select 1 from public.stk_count_lines l where l.org_id = new.org_id and l.count_id = new.id)
        or exists (select 1 from public.stk_count_lines l where l.org_id = new.org_id and l.count_id = new.id
                    and (l.counted_qty is null or l.system_qty is null)) then
      raise exception 'count_incomplete';
    end if;
  end if;
  return new;
end;
$$;
create trigger stk_counts_guard before insert or update or delete on public.stk_counts
  for each row execute function public.stk_counts_guard();

create function public.stk_count_lines_guard() returns trigger language plpgsql set search_path = '' as $$
declare parent_status text;
begin
  if tg_op <> 'INSERT' then
    select status into parent_status from public.stk_counts
      where org_id = old.org_id and id = old.count_id for update;
    if parent_status = 'locked' then raise exception 'count_locked'; end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  select status into parent_status from public.stk_counts
    where org_id = new.org_id and id = new.count_id for update;
  if parent_status = 'locked' then raise exception 'count_locked'; end if;
  return new;
end;
$$;
create trigger stk_count_lines_guard before insert or update or delete on public.stk_count_lines
  for each row execute function public.stk_count_lines_guard();

create function public.stk_checkpoint_skips_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if not exists (
    select 1 from public.stk_count_lines l join public.stk_counts c
      on c.org_id = l.org_id and c.id = l.count_id and c.warehouse_id = l.warehouse_id
    where l.org_id = new.org_id and l.id = new.count_line_id and c.status = 'locked'
      and c.counted_at >= new.physical_at
  ) then raise exception 'invalid_stock_checkpoint'; end if;
  return new;
end;
$$;
create trigger stk_checkpoint_skips_guard before insert on public.stk_checkpoint_skips
  for each row execute function public.stk_checkpoint_skips_guard();

alter table public.stk_counts enable row level security;
alter table public.stk_counts force row level security;
create policy stk_counts_org_guc on public.stk_counts to app_ledger
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
alter table public.stk_count_lines enable row level security;
alter table public.stk_count_lines force row level security;
create policy stk_count_lines_org_guc on public.stk_count_lines to app_ledger
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
alter table public.stk_checkpoint_skips enable row level security;
alter table public.stk_checkpoint_skips force row level security;
create policy stk_checkpoint_skips_org_guc on public.stk_checkpoint_skips to app_ledger
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));

revoke all on public.stk_counts, public.stk_count_lines, public.stk_checkpoint_skips
  from public, anon, authenticated, service_role;
revoke all on sequence public.stk_checkpoint_skips_id_seq from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.stk_counts, public.stk_count_lines to app_ledger;
grant select, insert on public.stk_checkpoint_skips to app_ledger;
grant usage on sequence public.stk_checkpoint_skips_id_seq to app_ledger;
