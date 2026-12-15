-- Rollback for supabase/migrations/20261216140000_account_custody_placement.sql
-- (spec 204 step 3.3). Owner-run only, in one transaction.
--
-- Order: ACCOUNT_CUSTODY_ROUTES off first (the custody route then answers 404); run the
-- operations rollback before this one, and the credential replica and custody rollbacks after.
--
-- Drops the recorded target release and the replica registry. Custody rows stay; without the
-- route nothing places or drains them. The ledger keeps the version, so the migration does not
-- run again; to restore, re-run its file by hand.
begin;
drop function if exists public.account_custody_acquire_on_target(uuid, text, text, text, text, uuid, jsonb, bigint, integer);
drop function if exists public.account_custody_drain(uuid, text, text, text, jsonb, bigint);
drop function if exists public.account_custody_place(uuid, text, jsonb, boolean, boolean);
drop function if exists public.account_custody_set_target_release(text, text);
drop table if exists public.account_custody_replicas;
drop table if exists public.account_custody_target_release;
commit;
