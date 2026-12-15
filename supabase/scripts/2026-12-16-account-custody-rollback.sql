-- Rollback for supabase/migrations/20261216120000_account_custody.sql (spec 204 step 3.1).
-- Owner-run only, in one transaction.
--
-- Order: first set ACCOUNT_CUSTODY_ROUTES off (or deploy a Hub build without slice 3), so no
-- route reads these objects; then run the later slice 3 rollbacks in reverse order
-- (operations, placement, credential replica); then this one. The claim route skips custody
-- while the switch is off, so every number returns to the legacy claim path.
--
-- Drops custody rows. Nothing else holds them: whatsapp_number_claims is untouched. The ledger
-- keeps the version, so the migration does not run again; to restore, re-run its file by hand.
begin;
drop function if exists public.account_custody_available(text);
drop function if exists public.account_custody_release(uuid, text, text, text, jsonb, bigint, jsonb);
drop function if exists public.account_custody_renew(uuid, text, text, text, jsonb, bigint, integer);
drop function if exists public.account_custody_acquire(uuid, text, text, text, text, uuid, jsonb, bigint, integer);
drop function if exists public.account_custody_is_holder(public.account_custody, jsonb);
drop function if exists public.account_custody_holder_valid(jsonb);
drop table if exists public.account_custody;
commit;
