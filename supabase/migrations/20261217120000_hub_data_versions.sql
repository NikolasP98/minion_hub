-- Hub load speed F3 (meta spec 205): per-org data versions for the Hub's in-process read cache.
--
-- Why not Valkey: Vercel serves the Hub from cle1 (us-east-2, next to the database) while the
-- Valkey host is the netcup server in Manassas, VA. One cache round trip from cle1 costs about
-- 14 ms, more than an in-region database statement, so a hit is checked against this table
-- instead (one statement) and the payload stays in the function's memory.
--
-- Every write to a table below bumps its org's version for one domain. The bump is a DEFERRED
-- constraint trigger: it runs at commit, after the transaction has taken all its other row
-- locks, so the version row is held for microseconds and cannot join a lock cycle with
-- business rows. A transaction bumps each (org, domain) at most once (bumped_xid).
--
-- Expand-only: one new table, one function, row triggers. Nothing dropped or tightened.
-- Undo: supabase/scripts/2026-12-17-hub-data-versions-rollback.sql (revert the Hub code first:
-- without the triggers the cache would only expire by age).
create table if not exists public.hub_data_versions (
  org_id     text not null,
  domain     text not null,
  version    bigint not null default 1,
  bumped_xid xid8,
  updated_at timestamptz not null default now(),
  primary key (org_id, domain)
);
--> statement-breakpoint

-- Counters only (org id, domain name, number). Readable by the app roles, never by the
-- public API roles; written only by the SECURITY DEFINER trigger function below.
alter table public.hub_data_versions enable row level security;
--> statement-breakpoint
drop policy if exists hub_data_versions_read on public.hub_data_versions;
--> statement-breakpoint
create policy hub_data_versions_read on public.hub_data_versions for select using (true);
--> statement-breakpoint
revoke all on public.hub_data_versions from anon, authenticated;
--> statement-breakpoint
grant select on public.hub_data_versions to app_ledger, service_role;
--> statement-breakpoint

create or replace function public.hub_data_version_bump()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  domain_name text := tg_argv[0];
  new_org text;
  old_org text;
begin
  -- org_id is text on most tables and uuid on org_apps; the json form reads both.
  if tg_op <> 'DELETE' then new_org := to_jsonb(new) ->> 'org_id'; end if;
  if tg_op <> 'INSERT' then old_org := to_jsonb(old) ->> 'org_id'; end if;
  if new_org is not null then
    insert into public.hub_data_versions as v (org_id, domain, bumped_xid)
    values (new_org, domain_name, pg_current_xact_id())
    on conflict (org_id, domain) do update
      set version = v.version + 1, bumped_xid = excluded.bumped_xid, updated_at = now()
      where v.bumped_xid is distinct from excluded.bumped_xid;
  end if;
  if old_org is not null and old_org is distinct from new_org then
    insert into public.hub_data_versions as v (org_id, domain, bumped_xid)
    values (old_org, domain_name, pg_current_xact_id())
    on conflict (org_id, domain) do update
      set version = v.version + 1, bumped_xid = excluded.bumped_xid, updated_at = now()
      where v.bumped_xid is distinct from excluded.bumped_xid;
  end if;
  return null;
end;
$$;
--> statement-breakpoint
revoke all on function public.hub_data_version_bump() from public;
--> statement-breakpoint

-- Domain → source tables. A cached read names the domains it depends on
-- (src/server/services/org-data-version.ts); keep the two lists in step.
do $$
declare
  pair text[];
begin
  foreach pair slice 1 in array array[
    -- shell: read on every request by hooks.server.ts and the (app) layout
    array['app_modules', 'shell'],
    array['org_apps', 'shell'],
    array['app_nav_config', 'shell'],
    array['app_table_config', 'shell'],
    -- catalog: the POS sell merge (listSellables) and event-type prices/currency
    array['fin_products', 'catalog'],
    array['fin_product_components', 'catalog'],
    array['stk_consumption', 'catalog'],
    array['stk_items', 'catalog'],
    array['pos_settings', 'catalog'],
    -- scheduling: appointments page configuration (resources, hours, event types, kinds)
    array['sched_resources', 'scheduling'],
    array['sched_schedules', 'scheduling'],
    array['sched_availability', 'scheduling'],
    array['sched_event_types', 'scheduling'],
    array['sched_event_type_resources', 'scheduling'],
    array['sched_event_kinds', 'scheduling']
  ] loop
    execute format('drop trigger if exists hub_data_version_bump on public.%I', pair[1]);
    execute format(
      'create constraint trigger hub_data_version_bump after insert or update or delete on public.%I '
      'deferrable initially deferred for each row execute function public.hub_data_version_bump(%L)',
      pair[1], pair[2]);
  end loop;
end $$;
