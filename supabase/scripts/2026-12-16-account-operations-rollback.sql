-- Rollback for supabase/migrations/20261216150000_account_operations.sql (spec 204 step 3.6).
-- Owner-run only, in one transaction.
--
-- Order: ACCOUNT_CUSTODY_ROUTES off first (the operations route then answers 404); this is the
-- first slice 3 rollback, followed by placement, credential replica and custody.
--
-- Drops the shared operation records. A retry that reaches another replica after this can no
-- longer be answered from the record; with custody off, no Gateway relies on it. The ledger
-- keeps the version, so the migration does not run again; to restore, re-run its file by hand.
begin;
drop function if exists public.account_operations_take_over(uuid, text, text, text, jsonb, bigint);
drop function if exists public.account_operation_record(uuid, text, text, text, jsonb, bigint, text, jsonb, text, jsonb);
drop function if exists public.account_operation_holder_ok(uuid, text, text, text, jsonb, bigint);
drop table if exists public.account_operations;
commit;
