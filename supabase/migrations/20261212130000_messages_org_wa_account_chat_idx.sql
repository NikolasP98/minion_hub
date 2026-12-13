-- Spec 168 S1 (review M2): covering partial index for the WhatsApp page's
-- conversation list (`loadScopedWhatsAppConversations` in messages.service.ts).
-- Without it the list reads the organisation through messages_org_agent_idx
-- (org_id only) and heap-fetches every one of its rows: on the interleaved CI
-- fixture that is about 120k heap pages and a 292-453 ms median against the
-- 250 ms budget. With it the grouping is an index-only scan over
-- (org_id, channel, account_id = any(...)), gateway_id read from the leaf.
--
-- Production gets it first with `create index concurrently if not exists`
-- (no write lock); IF NOT EXISTS makes this migration a no-op there while
-- fresh replays still get the index. If a deploy reaches this file before that
-- pre-build, the 5 s statement timeout rolls the build back and fails the
-- deploy instead of holding message writes for the whole build.
-- TODO(handoff): the production pre-build is an owner-run step before this merges
-- (no agent connects to production): run, outside a transaction,
--   create index concurrently if not exists messages_org_wa_account_chat_idx
--     on public.messages (org_id, channel, account_id, chat_id)
--     include (gateway_id, occurred_at) where chat_id is not null and is_group is not true;
-- then keep the catalog receipt (query in the PR body): public schema, on
-- public.messages, exact definition, indisready/indisvalid/indislive all true.
-- Recovery stays with the operator: an invalid same-name index verified to be this
-- one is dropped concurrently and rebuilt concurrently; any other object or
-- definition is investigated before anything is dropped. Pointer: minion-meta
-- proposals/2026-12-10-whatsapp-page-s1-open-ends.md §6.
--
-- Expand-only: one new index, nothing dropped, renamed or tightened.
-- Undo: supabase/scripts/2026-12-12-messages-org-wa-account-chat-idx-rollback.sql.
set local statement_timeout = '5s';

create index if not exists messages_org_wa_account_chat_idx
  on public.messages (org_id, channel, account_id, chat_id)
  include (gateway_id, occurred_at)
  where chat_id is not null and is_group is not true;

-- IF NOT EXISTS succeeds on any same-name index, including an invalid one left
-- by a failed concurrent build or one with another definition. Fail the
-- migration (and the release) unless the index is ready, valid and exact.
do $$
declare
  def text;
  usable boolean;
begin
  select regexp_replace(pg_get_indexdef(i.indexrelid), ' ON (public\.)?messages ', ' ON messages '),
         i.indisready and i.indisvalid and i.indislive
    into def, usable
    from pg_index i
   where i.indexrelid = to_regclass('public.messages_org_wa_account_chat_idx')
     and i.indrelid = 'public.messages'::regclass;
  if def is distinct from 'CREATE INDEX messages_org_wa_account_chat_idx ON messages USING btree '
       || '(org_id, channel, account_id, chat_id) INCLUDE (gateway_id, occurred_at) '
       || 'WHERE ((chat_id IS NOT NULL) AND (is_group IS NOT TRUE))'
     or not coalesce(usable, false) then
    raise exception 'messages_org_wa_account_chat_idx is not the expected ready and valid index: % (usable=%)',
      coalesce(def, 'missing'), usable;
  end if;
end $$;

set local statement_timeout = default;
