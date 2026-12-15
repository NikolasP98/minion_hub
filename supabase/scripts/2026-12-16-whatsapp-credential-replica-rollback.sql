-- Rollback for supabase/migrations/20261216130000_whatsapp_credential_replica.sql
-- (spec 204 step 3.2). Owner-run only, in one transaction.
--
-- Order: ACCOUNT_CUSTODY_ROUTES off first (the credential-replica route then answers 404 and
-- reads nothing); run the later slice 3 rollbacks before this one, and the custody rollback
-- after it.
--
-- Drops the stored ciphertext and wrapped keys. A Gateway restoring after this finds no
-- replica and needs a relink, the same as before the migration. The ledger keeps the version,
-- so the migration does not run again; to restore, re-run its file by hand.
begin;
drop function if exists public.whatsapp_credential_restore_source(uuid, text, text, text, jsonb, bigint);
drop function if exists public.whatsapp_credential_put_key(uuid, text, text, text, jsonb, bigint, integer, bytea);
drop function if exists public.whatsapp_credential_append(uuid, text, text, text, jsonb, bigint, jsonb);
drop function if exists public.whatsapp_credential_holder_ok(uuid, text, text, text, jsonb, bigint);
drop function if exists public.whatsapp_credential_slot(uuid, text);
drop table if exists public.whatsapp_credential_keys;
drop table if exists public.whatsapp_credential_watermark;
drop table if exists public.whatsapp_credential_replica;
commit;
