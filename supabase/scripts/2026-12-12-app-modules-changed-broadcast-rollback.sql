-- Rollback for supabase/migrations/20261212120000_app_modules_changed_broadcast.sql.
-- Owner-run only, inside one transaction (begin; <this file>; commit;).
--
-- Removes the trigger and its function. No data changes: app_modules rows stay
-- as they are. Open contact pages fall back to their existing refresh on
-- focus and reconnect (and the 12 s poll while the live channel is down).
-- The ledger keeps the version, so the migration does not run again; a later
-- migration must recreate the trigger if it is wanted back.
drop trigger if exists app_modules_changed_broadcast on public.app_modules;
drop function if exists public.hub_broadcast_app_modules_changed();
