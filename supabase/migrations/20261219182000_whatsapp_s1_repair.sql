-- Spec 203 S1. Accepted evidence and its initial pending marker must commit
-- together with the typed receipt. Processing never runs in the ingest request.
set local lock_timeout = '2s';
set local statement_timeout = '5s';

create table if not exists public.whatsapp_s1_mapping_evidence (
  org_id text not null,
  binding_id uuid not null,
  gateway_id uuid not null,
  account_id text not null,
  channel text not null default 'whatsapp' check (channel = 'whatsapp'),
  operation_id text not null,
  carrier_id uuid not null,
  carrier_chat_id text not null,
  source text not null check (source in ('live', 'history', 'outbound')),
  old_chat_id text not null check (old_chat_id ~ '^[0-9]{1,30}@(hosted[.])?lid$'),
  phone_chat_id text not null check (phone_chat_id ~ '^[+][1-9][0-9]{1,14}$'),
  created_at timestamptz not null default now(),
  next_attempt_at timestamptz not null default now(),
  processed_at timestamptz,
  primary key (org_id, binding_id, operation_id),
  check (carrier_chat_id in (old_chat_id, phone_chat_id))
);

create index if not exists whatsapp_s1_mapping_pending_idx
  on public.whatsapp_s1_mapping_evidence (next_attempt_at, org_id, binding_id, operation_id)
  where processed_at is null;

alter table public.whatsapp_s1_mapping_evidence enable row level security;
alter table public.whatsapp_s1_mapping_evidence force row level security;
revoke all on public.whatsapp_s1_mapping_evidence from public, anon, authenticated, app_ledger;
grant select, insert on public.whatsapp_s1_mapping_evidence to app_ledger;
grant update (next_attempt_at, processed_at) on public.whatsapp_s1_mapping_evidence to app_ledger;

drop policy if exists whatsapp_s1_mapping_evidence_org_guc on public.whatsapp_s1_mapping_evidence;
create policy whatsapp_s1_mapping_evidence_org_guc
  on public.whatsapp_s1_mapping_evidence
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
