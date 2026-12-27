-- Dormant Spec 200 L1. No assignment/backfill or shipping consumer is created.
create table if not exists public.gateway_session_authority (
  logical_gateway_id uuid not null references public.gateway(id),
  environment text not null check (environment in ('dev','prd')),
  canonical_key text not null check (octet_length(canonical_key) between 1 and 512),
  session_id text not null check (octet_length(session_id) between 1 and 512),
  owner_org_id uuid not null references public.organizations(id),
  personal_owner_profile_id uuid references public.profiles(id),
  storage_domain_id text not null check (octet_length(storage_domain_id) between 1 and 200),
  storage_incarnation text not null check (octet_length(storage_incarnation) between 1 and 200),
  transcript_locator text not null check (octet_length(transcript_locator) between 1 and 4096),
  generation bigint not null check (generation >= 1),
  state text not null check (state in ('certified','held','revoked')),
  certification_receipt text not null check (octet_length(certification_receipt) between 1 and 200),
  certifier_id uuid not null references public.profiles(id),
  delegation_ref text,
  provenance jsonb not null check (jsonb_typeof(provenance)='array' and jsonb_array_length(provenance) between 1 and 32),
  last_request_id text not null check (octet_length(last_request_id) between 1 and 200),
  last_request_digest text not null,
  primary key(logical_gateway_id,environment,canonical_key),
  unique(logical_gateway_id,environment,session_id)
);

create table if not exists public.gateway_session_authority_grants (
  logical_gateway_id uuid not null,
  environment text not null check (environment in ('dev','prd')),
  canonical_key text not null,
  grant_id text not null check (octet_length(grant_id) between 1 and 200),
  owner_org_id uuid not null references public.organizations(id),
  grantee_org_id uuid not null references public.organizations(id),
  subject_id text not null check (octet_length(subject_id) between 1 and 200),
  resource_type text not null check (resource_type='session'),
  actions text[] not null check (cardinality(actions) between 1 and 3 and actions <@ array['sessions.list','sessions.preview','chat.history']::text[]),
  fields text[] not null check (cardinality(fields) <= 64),
  expires_at timestamptz not null,
  revoked boolean not null default false,
  certification_receipt text not null check (octet_length(certification_receipt) between 1 and 200),
  primary key(logical_gateway_id,environment,canonical_key,grant_id),
  foreign key(logical_gateway_id,environment,canonical_key)
    references public.gateway_session_authority(logical_gateway_id,environment,canonical_key)
);

create table if not exists public.gateway_session_authority_receipts (
  logical_gateway_id uuid not null references public.gateway(id),
  environment text not null check (environment in ('dev','prd')),
  request_id text not null check (octet_length(request_id) between 1 and 200),
  request_digest text not null,
  owner_org_id uuid not null references public.organizations(id),
  canonical_key text not null,
  generation bigint not null check (generation >= 1),
  result jsonb not null check (result->>'version'='1'),
  primary key(logical_gateway_id,environment,request_id)
);

alter table public.gateway_session_authority enable row level security;
alter table public.gateway_session_authority force row level security;
alter table public.gateway_session_authority_grants enable row level security;
alter table public.gateway_session_authority_grants force row level security;
alter table public.gateway_session_authority_receipts enable row level security;
alter table public.gateway_session_authority_receipts force row level security;
-- No policies or role grants: server-owned transactions only, after canonical admission.
revoke all on public.gateway_session_authority, public.gateway_session_authority_grants,
  public.gateway_session_authority_receipts from public, anon, authenticated, app_ledger, service_role;
