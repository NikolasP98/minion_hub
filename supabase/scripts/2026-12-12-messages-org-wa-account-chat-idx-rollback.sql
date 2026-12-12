-- Rollback for supabase/migrations/20261212130000_messages_org_wa_account_chat_idx.sql.
-- Owner-run only, OUTSIDE a transaction (drop index concurrently cannot run inside one).
--
-- Removes the index and changes no data. The WhatsApp page's list falls back to
-- the org_id bitmap scan (slower, still correct). The ledger keeps the version,
-- so the migration does not run again; a later migration must recreate the index
-- if it is wanted back.
drop index concurrently if exists public.messages_org_wa_account_chat_idx;
