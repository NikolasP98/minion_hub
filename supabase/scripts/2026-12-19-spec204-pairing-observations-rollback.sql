-- Rollback for supabase/migrations/20261219120000_spec204_pairing_observations.sql.
-- Owner-run only, inside one transaction (begin; <this file>; commit;).
--
-- Deletes every pairing receipt, observation source and imported observation, and any
-- `pairing` or `observations` cutover record. Pending requests keep their rows; only the
-- three added columns go. The ledger keeps the version, so the migration does not run
-- again; a later migration must recreate what is wanted back.
set local lock_timeout = '2s';

drop table if exists public.org_agent_observations;
drop table if exists public.org_observation_sources;
drop table if exists public.channel_pairing_receipts;

delete from public.gateway_family_cutover where family in ('pairing', 'observations');
alter table public.gateway_family_cutover drop constraint if exists gateway_family_cutover_family_check;
alter table public.gateway_family_cutover add constraint gateway_family_cutover_family_check
  check (family in ('agents', 'cron'));

alter table public.channel_pairing_requests
  drop column if exists expires_at,
  drop column if exists generation,
  drop column if exists channel_id;
