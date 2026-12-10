-- One WhatsApp number, one gateway account (meta proposal
-- 2026-12-02-whatsapp-stop-unrequested-relinks, slice S1).
-- The number (E.164 digits, no '+') is the primary key, so two claims for one
-- number can never both exist. A gateway asks for the claim at pairing and at
-- account start; only the holder starts the account. Written only by the
-- gateway's server-token route through the bypass role: RLS on, no policy and
-- no grant leaves the data API roles nothing.
-- Unique-version replay of 20261204120000_whatsapp_number_claims.sql.

create table if not exists public.whatsapp_number_claims (
  number     text primary key check (number ~ '^[0-9]{6,20}$'),
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  account_id text not null check (char_length(btrim(account_id)) between 1 and 200),
  claimed_at timestamptz not null default now()
);

-- IF NOT EXISTS does not validate an incumbent table. Refuse drift rather than
-- changing its data or guessing how to repair it. The runner rolls this entire
-- file and the ledger write back together if this check fails.
do $$
declare
  claims regclass := 'public.whatsapp_number_claims'::regclass;
  number_column smallint;
  account_column smallint;
  gateway_column smallint;
  gateway_pk_column smallint;
  shape jsonb;
begin
  if (select relkind from pg_catalog.pg_class where oid = claims) <> 'r' then
    raise exception 'Incompatible whatsapp_number_claims relation';
  end if;
  lock table public.whatsapp_number_claims in access exclusive mode;

  select jsonb_object_agg(a.attname, jsonb_build_array(
    pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull,
    pg_catalog.pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated
  ))
  into shape
  from pg_catalog.pg_attribute a
  left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where a.attrelid = claims and a.attnum > 0 and not a.attisdropped;

  if shape is distinct from '{
    "number":     ["text", true, null, "", ""],
    "gateway_id": ["uuid", true, null, "", ""],
    "account_id": ["text", true, null, "", ""],
    "claimed_at": ["timestamp with time zone", true, "now()", "", ""]
  }'::jsonb then
    raise exception 'Incompatible whatsapp_number_claims columns';
  end if;

  select attnum into number_column from pg_catalog.pg_attribute
    where attrelid = claims and attname = 'number';
  select attnum into account_column from pg_catalog.pg_attribute
    where attrelid = claims and attname = 'account_id';
  select attnum into gateway_column from pg_catalog.pg_attribute
    where attrelid = claims and attname = 'gateway_id';
  select attnum into gateway_pk_column from pg_catalog.pg_attribute
    where attrelid = 'public.gateway'::regclass and attname = 'id';

  if (select count(*) from pg_catalog.pg_constraint where conrelid = claims and contype <> 'n') <> 4
    or exists (select 1 from pg_catalog.pg_constraint where conrelid = claims
      and (not convalidated or condeferrable))
    or not exists (select 1 from pg_catalog.pg_constraint where conrelid = claims
      and contype = 'p' and conkey = array[number_column])
    or not exists (select 1 from pg_catalog.pg_constraint where conrelid = claims
      and contype = 'f' and conkey = array[gateway_column] and confrelid = 'public.gateway'::regclass
      and confkey = array[gateway_pk_column] and confdeltype = 'c' and confupdtype = 'a'
      and confmatchtype = 's')
    or not exists (select 1 from pg_catalog.pg_constraint where conrelid = claims
      and contype = 'c' and conkey = array[number_column]
      and translate(pg_catalog.pg_get_expr(conbin, conrelid), ' ()', '') =
        'number~''^[0-9]{6,20}$''::text')
    or not exists (select 1 from pg_catalog.pg_constraint where conrelid = claims
      and contype = 'c' and conkey = array[account_column]
      and translate(pg_catalog.pg_get_expr(conbin, conrelid), ' ()', '') =
        'char_lengthbtrimaccount_id>=1ANDchar_lengthbtrimaccount_id<=200')
  then
    raise exception 'Incompatible whatsapp_number_claims constraints';
  end if;

  if exists (select 1 from pg_catalog.pg_policy where polrelid = claims)
    or exists (select 1 from pg_catalog.pg_inherits where inhrelid = claims or inhparent = claims)
    or exists (select 1 from pg_catalog.pg_trigger where tgrelid = claims and not tgisinternal) then
    raise exception 'Incompatible whatsapp_number_claims policy, inheritance or triggers';
  end if;
end
$$;

comment on table public.whatsapp_number_claims is
  'Which gateway account may run each WhatsApp number. Released by the gateway when the account is logged out from the hub ("Remove account").';

alter table public.whatsapp_number_claims enable row level security;
alter table public.whatsapp_number_claims force row level security;
revoke all on public.whatsapp_number_claims from public, anon, authenticated;
