-- Spec 203 S1. Expand only. Existing producers and rows retain ordinary behavior.
-- A new account-bound service grant and compatible API/worker activation are
-- both required before this schema can hold protected capture data.
set local lock_timeout = '2s';
set local statement_timeout = '5s';

alter table public.messages
  add column if not exists whatsapp_s1_capture boolean not null default false;

-- Only the release lane can register a build after the compatible API and
-- worker floor has been witnessed. Applying this migration admits nothing.
create table if not exists public.whatsapp_s1_admission (
  active_api_ref text primary key check (active_api_ref ~ '^[0-9a-f]{40}$'),
  active_worker_ref text not null check (active_worker_ref ~ '^[0-9a-f]{40}$'),
  api_floor_ref text not null check (api_floor_ref ~ '^[0-9a-f]{40}$'),
  worker_floor_ref text not null check (worker_floor_ref ~ '^[0-9a-f]{40}$'),
  open boolean not null default false,
  qualified_at timestamptz not null
);

alter table public.whatsapp_s1_admission enable row level security;
alter table public.whatsapp_s1_admission force row level security;
revoke all on public.whatsapp_s1_admission from public, anon, authenticated, app_ledger;

-- A dedicated grant is the principal, not a gateway token selected by a request
-- hint. A renewal can retain id for the same approved account and must advance
-- revision. The Hub compares policy_revision to the locked current revision.
create table if not exists public.whatsapp_s1_ingest_grants (
  id uuid primary key default gen_random_uuid(),
  token_sha256 text not null unique check (token_sha256 ~ '^[0-9a-f]{64}$'),
  org_id uuid not null references public.organizations(id) on delete cascade,
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  channel_id text not null references public.channels(id) on delete cascade,
  account_id text not null check (char_length(account_id) between 1 and 256),
  revision bigint not null default 1 check (revision > 0),
  policy_revision bigint not null check (policy_revision > 0),
  expires_at timestamptz not null,
  revoked_at timestamptz
);

alter table public.whatsapp_s1_ingest_grants enable row level security;
alter table public.whatsapp_s1_ingest_grants force row level security;
revoke all on public.whatsapp_s1_ingest_grants from public, anon, authenticated, app_ledger;
drop policy if exists whatsapp_s1_ingest_grants_org_guc on public.whatsapp_s1_ingest_grants;
create policy whatsapp_s1_ingest_grants_org_guc
  on public.whatsapp_s1_ingest_grants
  using (org_id::text = current_setting('app.current_org_id', true))
  with check (org_id::text = current_setting('app.current_org_id', true));

-- Keep each receipt's original operation and result across lease renewals.
-- Changes to the account or the operation body never reuse a receipt.
create table if not exists public.whatsapp_s1_ingest_receipts (
  org_id text not null,
  binding_id uuid not null,
  gateway_id uuid not null,
  account_id text not null,
  kind text not null check (kind in ('capture', 'mapping')),
  operation_id text not null,
  provider_message_id text not null,
  operation_fingerprint text not null check (operation_fingerprint ~ '^[0-9a-f]{64}$'),
  result text not null check (
    (kind = 'capture' and result in ('stored', 'already-present')) or
    (kind = 'mapping' and result = 'evidence-stored')
  ),
  created_at timestamptz not null default now(),
  primary key (org_id, binding_id, kind, operation_id)
);

alter table public.whatsapp_s1_ingest_receipts enable row level security;
alter table public.whatsapp_s1_ingest_receipts force row level security;
revoke all on public.whatsapp_s1_ingest_receipts from public, anon, authenticated, app_ledger;
grant select, insert on public.whatsapp_s1_ingest_receipts to app_ledger;

drop policy if exists whatsapp_s1_ingest_receipts_org_guc on public.whatsapp_s1_ingest_receipts;
create policy whatsapp_s1_ingest_receipts_org_guc
  on public.whatsapp_s1_ingest_receipts
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));
