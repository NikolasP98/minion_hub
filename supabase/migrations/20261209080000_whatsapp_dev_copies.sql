-- Keep the existing primary claim untouched. This relation is only a second,
-- isolated device. No application or browser role can read it directly.
create table public.whatsapp_dev_copy_claims (
  number text primary key check (number ~ '^[0-9]{6,20}$'),
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  account_id text not null check (account_id ~ '^dev-copy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  claimed_at timestamptz not null default now(),
  unique (gateway_id, account_id)
);

create table public.whatsapp_dev_copy_sends (
  id uuid primary key,
  number text not null references public.whatsapp_dev_copy_claims(number) on delete cascade,
  gateway_id uuid not null,
  account_id text not null,
  payload_hash text not null check (length(payload_hash) = 64),
  expires_at timestamptz not null
);
create index whatsapp_dev_copy_sends_expiry on public.whatsapp_dev_copy_sends(expires_at);

alter table public.whatsapp_dev_copy_claims enable row level security;
alter table public.whatsapp_dev_copy_claims force row level security;
alter table public.whatsapp_dev_copy_sends enable row level security;
alter table public.whatsapp_dev_copy_sends force row level security;
revoke all on public.whatsapp_dev_copy_claims, public.whatsapp_dev_copy_sends from public, anon, authenticated;
