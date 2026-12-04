-- One WhatsApp number, one gateway account (meta proposal
-- 2026-12-02-whatsapp-stop-unrequested-relinks, slice S1).
-- The number (E.164 digits, no '+') is the primary key, so two claims for one
-- number can never both exist. A gateway asks for the claim at pairing and at
-- account start; only the holder starts the account. Written only by the
-- gateway's server-token route through the bypass role: RLS on, no policy and
-- no grant leaves the data API roles nothing.

create table if not exists public.whatsapp_number_claims (
  number     text primary key check (number ~ '^[0-9]{6,20}$'),
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  account_id text not null check (char_length(btrim(account_id)) between 1 and 200),
  claimed_at timestamptz not null default now()
);

comment on table public.whatsapp_number_claims is
  'Which gateway account may run each WhatsApp number. Released by the gateway when the account is logged out from the hub ("Remove account").';

alter table public.whatsapp_number_claims enable row level security;
alter table public.whatsapp_number_claims force row level security;
revoke all on public.whatsapp_number_claims from public, anon, authenticated;
