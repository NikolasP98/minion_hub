-- Fixture-only undo. Never a production rollback or deletion of live evidence.
do $guard$
declare fixture_schema text := current_setting('minion.l1.fixture_schema',true);
begin
  if current_setting('minion.l1.fixture_undo',true) is distinct from 'approved'
    or current_setting('minion.l1.live_consumers',true) is distinct from 'none'
    or fixture_schema is null or fixture_schema !~ '^qc_job_stock_[a-f0-9]{32}$'
    or current_user <> 'minion_qc' or current_database() !~ '^minion_qc_[a-z0-9_]+$'
    or (select shobj_description(oid,'pg_database') from pg_database where datname=current_database())
      is distinct from 'minion-360-disposable:v1'
  then raise exception 'L1 undo requires an explicitly approved owned disposable fixture without live consumers'; end if;
  -- The exact tables must belong to the isolated fixture, never public/live rows.
  if exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where c.oid in ('public.gateway_session_authority'::regclass,
      'public.gateway_session_authority_grants'::regclass,
      'public.gateway_session_authority_receipts'::regclass) and n.nspname <> fixture_schema)
  then raise exception 'L1 undo refuses non-fixture evidence'; end if;
  if exists(select 1 from public.gateway_session_authority c
    where c.storage_domain_id <> 'fixture-domain'
      or exists(select 1 from jsonb_array_elements_text(c.provenance) ref where ref not like 'fixture:%'))
    or exists(select 1 from public.gateway_session_authority_receipts r
      where exists(select 1 from jsonb_array_elements_text(r.result->'provenance') ref where ref not like 'fixture:%'))
  then raise exception 'L1 undo refuses live evidence'; end if;
end
$guard$;
drop table public.gateway_session_authority_grants;
drop table public.gateway_session_authority_receipts;
drop table public.gateway_session_authority;
