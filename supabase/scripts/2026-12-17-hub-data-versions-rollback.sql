-- Rollback for supabase/migrations/20261217120000_hub_data_versions.sql (meta spec 205, F3).
-- Owner-run only, in one transaction, AFTER the Hub code that reads hub_data_versions is reverted:
-- with the triggers gone a running Hub would keep cached reads until they age out (10 min).
--
-- Removes the version table, its triggers and the bump function. No business data changes.
-- The ledger keeps the version, so the migration does not run again; to restore, re-run its file
-- by hand.
begin;
set local lock_timeout = '5s';
do $$
declare
  t text;
begin
  foreach t in array array[
    'app_modules', 'org_apps', 'app_nav_config', 'app_table_config',
    'fin_products', 'fin_product_components', 'stk_consumption', 'stk_items', 'pos_settings',
    'sched_resources', 'sched_schedules', 'sched_availability', 'sched_event_types',
    'sched_event_type_resources', 'sched_event_kinds'
  ] loop
    execute format('drop trigger if exists hub_data_version_bump on public.%I', t);
  end loop;
end $$;
drop function if exists public.hub_data_version_bump();
drop table if exists public.hub_data_versions;
commit;
