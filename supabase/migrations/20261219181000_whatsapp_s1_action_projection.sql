-- Spec 203 S1. Keep ordinary action inputs separate from display history.
-- Repair records the previous chat key for a moved ordinary message without
-- rewriting any of its existing non-chat fields.
set local lock_timeout = '2s';
set local statement_timeout = '5s';

create table if not exists public.whatsapp_s1_action_chat_keys (
  org_id text not null,
  message_id uuid not null references public.messages(id) on delete cascade,
  original_chat_id text not null,
  primary key (org_id, message_id)
);

create index if not exists whatsapp_s1_action_chat_keys_chat_idx
  on public.whatsapp_s1_action_chat_keys (org_id, original_chat_id, message_id);

alter table public.whatsapp_s1_action_chat_keys enable row level security;
alter table public.whatsapp_s1_action_chat_keys force row level security;
revoke all on public.whatsapp_s1_action_chat_keys from public, anon, authenticated, app_ledger;
grant select, insert on public.whatsapp_s1_action_chat_keys to app_ledger;
drop policy if exists whatsapp_s1_action_chat_keys_org_guc on public.whatsapp_s1_action_chat_keys;
create policy whatsapp_s1_action_chat_keys_org_guc
  on public.whatsapp_s1_action_chat_keys
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));

create or replace view public.messages_for_actions with (security_invoker = true) as
select
  m.id, m.client_id, m.org_id, m.gateway_id, m.direction, m.channel, m.account_id,
  m.chat_id, m.is_group, m.sender_id,
  m.sender_name, m.sender_handle, m.is_bot, m.content, m.message_id, m.agent_id,
  m.session_key, m.success, m.error, m.occurred_at, m.created_at, m.metadata
from public.messages m
where not m.whatsapp_s1_capture and not exists (
  select 1 from public.whatsapp_s1_action_chat_keys original
  where original.org_id = m.org_id and original.message_id = m.id
)
union all
select
  m.id, m.client_id, m.org_id, m.gateway_id, m.direction, m.channel, m.account_id,
  original.original_chat_id as chat_id, m.is_group, m.sender_id,
  m.sender_name, m.sender_handle, m.is_bot, m.content, m.message_id, m.agent_id,
  m.session_key, m.success, m.error, m.occurred_at, m.created_at, m.metadata
from public.messages m
join public.whatsapp_s1_action_chat_keys original
  on original.org_id = m.org_id and original.message_id = m.id
where not m.whatsapp_s1_capture;

revoke all on public.messages_for_actions from public, anon, authenticated;
grant select on public.messages_for_actions to app_ledger;

-- Journey's deterministic first-contact event is a model input during
-- analysis. Authorised display still reads the original CRM stats view.
create or replace view public.crm_contact_action_first_contact with (security_invoker = true) as
select ci.contact_id, ci.org_id, min(coalesce(m.occurred_at, m.created_at)) as first_contact_at
from public.crm_contact_identities ci
join public.messages_for_actions m
  on m.org_id = ci.org_id and m.channel = ci.channel and m.chat_id = ci.external_id
where m.is_bot is not true
group by ci.contact_id, ci.org_id;

revoke all on public.crm_contact_action_first_contact from public, anon, authenticated;
grant select on public.crm_contact_action_first_contact to app_ledger;
