-- Expand-only (meta spec 214): operating costs a person records, and the organization's cost types.
-- The running hub reads neither. Undo: hide the page; the table and the column can stay unused.
-- Rows are never deleted: removing a cost sets voided_at, so app_ledger gets no DELETE.
create table public.fin_costs (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  type_id text not null,
  amount numeric(11,2) not null check (amount > 0),
  currency text not null,
  cadence text not null check (cadence in ('once','monthly')),
  covers_from date not null,
  covers_to date,
  note text check (char_length(note) <= 500),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  voided_by uuid,
  voided_at timestamptz,
  constraint fin_costs_days_check check (
    case cadence
      when 'once' then covers_to is not null and covers_to - covers_from between 0 and 365
      else extract(day from covers_from) = 1
        and (covers_to is null or (covers_to > covers_from and extract(day from covers_to + 1) = 1))
    end
  ),
  constraint fin_costs_voided_check check (voided_at is not null or voided_by is null)
);
create index fin_costs_org_from_idx on public.fin_costs (org_id, covers_from);
alter table public.fin_costs enable row level security;
alter table public.fin_costs force row level security;
create policy fin_costs_org on public.fin_costs to app_ledger
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
revoke all on public.fin_costs from public;
-- Supabase's default privileges grant every new table to the API roles; salaries need none.
do $$ declare api_role text; begin
  foreach api_role in array array['anon', 'authenticated', 'service_role', 'app_assistant_ro'] loop
    if exists (select 1 from pg_roles where rolname = api_role) then
      execute format('revoke all on public.fin_costs from %I', api_role);
    end if;
  end loop;
end $$;
grant select, insert, update on public.fin_costs to app_ledger;
comment on table public.fin_costs is
  'Operating costs recorded by a person. Sensitive (salaries): owners, admins and finance:manage only.';

alter table public.fin_settings add column cost_types jsonb
  check (cost_types is null or jsonb_typeof(cost_types) = 'array');
comment on column public.fin_settings.cost_types is
  'Cost types [{id,label,kind,enabled}]; null means the defaults in src/lib/finance/cost-types.ts.';
