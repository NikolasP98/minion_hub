-- Rollback for supabase/migrations/20261217130000_crm_chat_threads.sql (meta spec 205, F3).
-- Owner-run only, in one transaction. Safe with the new Hub code still running: without
-- crm_chat_threads_state the conversation list reads the message ledger as before.
--
-- Removes the precomputed inbox threads, their triggers and functions. Messages are not
-- touched. The ledger keeps the version, so the migration does not run again; to restore,
-- re-run its file by hand, then CALL public.crm_chat_threads_backfill() outside a transaction.
begin;
set local lock_timeout = '5s';
drop trigger if exists crm_chat_threads_message_insert on public.messages;
drop trigger if exists crm_chat_threads_message_change on public.messages;
drop procedure if exists public.crm_chat_threads_backfill(integer);
drop function if exists public.crm_chat_threads_on_message_insert();
drop function if exists public.crm_chat_threads_on_message_change();
drop function if exists public.crm_chat_threads_apply(public.messages);
drop function if exists public.crm_chat_threads_rebuild(text, text[], text[]);
drop function if exists public.crm_chat_thread_later(timestamptz, uuid, timestamptz, uuid);
drop function if exists public.crm_chat_thread_lock_key(text, text, text);
drop table if exists public.crm_chat_threads_state;
drop table if exists public.crm_chat_threads;
commit;
