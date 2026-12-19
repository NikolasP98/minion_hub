-- Rollback for supabase/migrations/20261215120000_spec204_logical_binding.sql.
-- Owner-run only, inside one transaction (begin; <this file>; commit;).
--
-- Block 1 alone (the ten triggers) is the safe partial rollback: channel, binding and
-- plugin writes stop bumping revisions, and nothing else reads the new tables until a
-- workload identity is issued. Blocks 2 and 3 remove the tables and functions too, and
-- delete any workload identities, placements, cutover records, org agents and org jobs.
-- The ledger keeps the version, so the migration does not run again; a later migration
-- must recreate what is wanted back.
set local lock_timeout = '2s';

-- 1. Triggers.
drop trigger if exists spec204_org_revision on public.channels;
drop trigger if exists spec204_org_revision_upd on public.channels;
drop trigger if exists spec204_org_revision on public.channel_bindings;
drop trigger if exists spec204_org_revision_upd on public.channel_bindings;
drop trigger if exists spec204_org_revision on public.plugin_org_disabled;
drop trigger if exists spec204_org_revision_upd on public.plugin_org_disabled;
drop trigger if exists spec204_org_revision on public.org_agent_runtime;
drop trigger if exists spec204_org_revision_upd on public.org_agent_runtime;
drop trigger if exists spec204_org_revision on public.org_cron_jobs;
drop trigger if exists spec204_org_revision_upd on public.org_cron_jobs;

-- 2. Tables.
drop table if exists public.org_cron_jobs;
drop table if exists public.org_agent_runtime;
drop table if exists public.gateway_family_cutover;
drop table if exists public.gateway_org_revision;
drop table if exists public.org_binding_placement;
drop table if exists public.gateway_workload_identity;

-- 3. Functions.
drop function if exists public.spec204_org_revision_trigger();
drop function if exists public.spec204_bump_org_revision(uuid, uuid);
