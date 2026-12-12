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
-- then check pg_index.indisvalid. Pointer: minion-meta
-- proposals/2026-12-10-whatsapp-page-s1-open-ends.md §6.
--
-- Expand-only: one new index, nothing dropped, renamed or tightened.
-- Undo: supabase/scripts/2026-12-12-messages-org-wa-account-chat-idx-rollback.sql.
set local statement_timeout = '5s';

create index if not exists messages_org_wa_account_chat_idx
  on public.messages (org_id, channel, account_id, chat_id)
  include (gateway_id, occurred_at)
  where chat_id is not null and is_group is not true;

set local statement_timeout = default;
