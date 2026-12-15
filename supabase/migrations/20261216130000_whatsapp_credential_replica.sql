-- Spec 204 slice 3 step 3.2: encrypted WhatsApp credential replica (proposal 0c items 1-3,
-- meta proposals/2026-12-08-whatsapp-persistent-hub-inbox.md).
--
-- The holder's writer seals every Baileys state batch before it leaves the writer, so the Hub
-- stores ciphertext only. Each slot is opaque (a hash the Gateway computes), each generation is
-- the custody generation of migration 20261216120000, and each entry has a contiguous sequence
-- within its generation: entry 1 is a snapshot, later entries are deltas.
--
-- Writes go only through the functions below, gated by the current custody holder and
-- generation. RLS forced, no policy and no grant: the data API roles read nothing. Hub SQL
-- roles can read rows as the table owner, but they hold no data key: data keys are stored
-- only wrapped by a key outside the Hub.
--
-- Nothing writes these tables until a Gateway enables the per-slot upload flag, which
-- defaults to off.
--
-- Undo: supabase/scripts/2026-12-16-whatsapp-credential-replica-rollback.sql.

create table if not exists public.whatsapp_credential_replica (
  org_id      uuid not null,
  slot        text not null check (slot ~ '^[0-9a-f]{64}$'),
  generation  bigint not null check (generation >= 1),
  seq         bigint not null check (seq >= 1),
  kind        text not null check (kind in ('snapshot', 'delta')),
  key_version integer not null check (key_version >= 1),
  nonce       bytea not null check (octet_length(nonce) = 12),
  -- 3 MiB: one entry plus its JSON must fit Vercel's 4.5 MB request limit (review 861-m3).
  ciphertext  bytea not null check (octet_length(ciphertext) between 17 and 3145728),
  -- sha256(nonce || ciphertext): a retried entry must be byte-identical, with the same kind
  -- and key version.
  digest      text not null check (digest ~ '^[0-9a-f]{64}$'),
  created_at  timestamptz not null default now(),
  primary key (org_id, slot, generation, seq),
  check (kind = 'snapshot' or seq > 1),
  check (kind = 'delta' or seq = 1)
);

-- Contiguous acknowledged position per slot and generation. `account_id` binds the slot to
-- the custody row that fences it.
create table if not exists public.whatsapp_credential_watermark (
  org_id      uuid not null,
  slot        text not null check (slot ~ '^[0-9a-f]{64}$'),
  generation  bigint not null check (generation >= 1),
  account_id  text not null,
  environment text not null check (environment in ('dev', 'prd')),
  acked_seq   bigint not null default 0 check (acked_seq >= 0),
  updated_at  timestamptz not null default now(),
  primary key (org_id, slot, generation)
);

-- Per-slot data keys, wrapped by a key the Hub never holds. Insert-only per version.
create table if not exists public.whatsapp_credential_keys (
  org_id      uuid not null,
  slot        text not null check (slot ~ '^[0-9a-f]{64}$'),
  key_version integer not null check (key_version >= 1),
  wrapped_key bytea not null check (octet_length(wrapped_key) between 40 and 512),
  created_at  timestamptz not null default now(),
  primary key (org_id, slot, key_version)
);

comment on table public.whatsapp_credential_replica is
  'Spec 204 step 3.2: sealed WhatsApp credential snapshot and journal per opaque slot and custody generation. Ciphertext only.';
comment on table public.whatsapp_credential_keys is
  'Spec 204 step 3.2: per-slot data keys, wrapped outside the Hub. The Hub cannot unwrap them.';

alter table public.whatsapp_credential_replica enable row level security;
alter table public.whatsapp_credential_replica force row level security;
alter table public.whatsapp_credential_watermark enable row level security;
alter table public.whatsapp_credential_watermark force row level security;
alter table public.whatsapp_credential_keys enable row level security;
alter table public.whatsapp_credential_keys force row level security;
revoke all on public.whatsapp_credential_replica from public, anon, authenticated;
revoke all on public.whatsapp_credential_watermark from public, anon, authenticated;
revoke all on public.whatsapp_credential_keys from public, anon, authenticated;

-- The slot is derived from (org, account), as the gateway's credentialSlot() does, so a holder
-- of one account can never write, key or read another account's slot.
create or replace function public.whatsapp_credential_slot(p_org uuid, p_account text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select encode(sha256(convert_to('minion-cred-slot:v1', 'UTF8') || '\x00'::bytea
    || convert_to(p_org::text, 'UTF8') || '\x00'::bytea || convert_to(p_account, 'UTF8')), 'hex')
$$;

-- The caller must be the current custody holder at exactly this generation, not fenced, and
-- naming the slot of that account.
create or replace function public.whatsapp_credential_holder_ok(
  p_org uuid,
  p_account text,
  p_environment text,
  p_slot text,
  p_holder jsonb,
  p_generation bigint
) returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select p_slot = public.whatsapp_credential_slot(p_org, p_account) and exists (
    select 1 from public.account_custody c
     where c.org_id = p_org and c.plugin = 'whatsapp' and c.account_id = p_account
       and c.environment = p_environment and c.mode = 'managed'
       and c.state in ('held', 'draining') and c.generation = p_generation
       and c.isolation_proof_ref is null
       and public.account_custody_holder_valid(p_holder)
       and public.account_custody_is_holder(c, p_holder)
  )
$$;

-- Append sealed entries. Idempotent: a retried entry at or below the watermark must match
-- byte for byte. Only the next contiguous sequence advances the watermark; anything after a
-- gap is not stored, and the caller resends from the returned watermark.
-- Outcomes: ok | gap | conflict | fenced | invalid.
create or replace function public.whatsapp_credential_append(
  p_org uuid,
  p_account text,
  p_environment text,
  p_slot text,
  p_holder jsonb,
  p_generation bigint,
  p_entries jsonb
) returns table (outcome text, acked_seq bigint)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  w public.whatsapp_credential_watermark;
  e jsonb;
  v_seq bigint;
  v_nonce bytea;
  v_cipher bytea;
  v_digest text;
  v_existing public.whatsapp_credential_replica;
  v_outcome text := 'ok';
begin
  if jsonb_typeof(p_entries) <> 'array' or jsonb_array_length(p_entries) > 500 then
    return query select 'invalid'::text, null::bigint;
    return;
  end if;
  -- Lock the custody row so a release or acquire cannot interleave with this append.
  perform 1 from public.account_custody c
   where c.org_id = p_org and c.plugin = 'whatsapp' and c.account_id = p_account
     and c.environment = p_environment
   for share;
  if not public.whatsapp_credential_holder_ok(p_org, p_account, p_environment, p_slot, p_holder, p_generation) then
    return query select 'fenced'::text, null::bigint;
    return;
  end if;

  insert into public.whatsapp_credential_watermark (org_id, slot, generation, account_id, environment)
  values (p_org, p_slot, p_generation, p_account, p_environment)
  on conflict (org_id, slot, generation) do nothing;
  select * into w from public.whatsapp_credential_watermark x
   where x.org_id = p_org and x.slot = p_slot and x.generation = p_generation
   for update;
  if w.account_id <> p_account or w.environment <> p_environment then
    return query select 'invalid'::text, w.acked_seq;
    return;
  end if;

  for e in select value from jsonb_array_elements(p_entries) order by (value ->> 'seq')::bigint loop
    v_seq := (e ->> 'seq')::bigint;
    v_nonce := decode(e ->> 'nonce', 'base64');
    v_cipher := decode(e ->> 'ciphertext', 'base64');
    v_digest := encode(sha256(v_nonce || v_cipher), 'hex');
    if v_seq <= w.acked_seq then
      select * into v_existing from public.whatsapp_credential_replica r
       where r.org_id = p_org and r.slot = p_slot and r.generation = p_generation and r.seq = v_seq;
      -- A retry must match in full: kind and key version too (review 861-m4).
      if v_existing.digest is distinct from v_digest
         or v_existing.kind is distinct from e ->> 'kind'
         or v_existing.key_version is distinct from (e ->> 'keyVersion')::integer then
        v_outcome := 'conflict';
        exit;
      end if;
      continue;
    end if;
    if v_seq <> w.acked_seq + 1 then
      v_outcome := 'gap';
      exit;
    end if;
    insert into public.whatsapp_credential_replica
      (org_id, slot, generation, seq, kind, key_version, nonce, ciphertext, digest)
    values (p_org, p_slot, p_generation, v_seq, e ->> 'kind', (e ->> 'keyVersion')::integer,
            v_nonce, v_cipher, v_digest);
    w.acked_seq := v_seq;
  end loop;

  update public.whatsapp_credential_watermark x
     set acked_seq = w.acked_seq, updated_at = now()
   where x.org_id = p_org and x.slot = p_slot and x.generation = p_generation;
  return query select v_outcome, w.acked_seq;
end
$$;

-- Register a wrapped data key version for a slot. Insert-only: an existing version with
-- different bytes is a conflict. Outcomes: ok | conflict | fenced.
create or replace function public.whatsapp_credential_put_key(
  p_org uuid,
  p_account text,
  p_environment text,
  p_slot text,
  p_holder jsonb,
  p_generation bigint,
  p_key_version integer,
  p_wrapped bytea
) returns table (outcome text)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_existing bytea;
begin
  if not public.whatsapp_credential_holder_ok(p_org, p_account, p_environment, p_slot, p_holder, p_generation) then
    return query select 'fenced'::text;
    return;
  end if;
  insert into public.whatsapp_credential_keys (org_id, slot, key_version, wrapped_key)
  values (p_org, p_slot, p_key_version, p_wrapped)
  on conflict (org_id, slot, key_version) do nothing;
  select k.wrapped_key into v_existing from public.whatsapp_credential_keys k
   where k.org_id = p_org and k.slot = p_slot and k.key_version = p_key_version;
  return query select case when v_existing = p_wrapped then 'ok' else 'conflict' end;
end
$$;

-- The restore source for a new holder: the newest earlier generation of this slot, its
-- watermark, and the final sequence the previous holder recorded at release. The caller must
-- hold custody at a newer generation. The restore rule (watermark = final sequence, no gap)
-- is checked by the caller before it publishes a working copy.
create or replace function public.whatsapp_credential_restore_source(
  p_org uuid,
  p_account text,
  p_environment text,
  p_slot text,
  p_holder jsonb,
  p_generation bigint
) returns table (outcome text, source_generation bigint, acked_seq bigint, final_seq bigint)
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  w public.whatsapp_credential_watermark;
  v_final bigint;
begin
  if not public.whatsapp_credential_holder_ok(p_org, p_account, p_environment, p_slot, p_holder, p_generation) then
    return query select 'fenced'::text, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  select * into w from public.whatsapp_credential_watermark x
   -- Only the previous holder's generation (acquire advances by exactly one). An older one
   -- would restore state that generation p_generation - 1 changed (review 861-m1).
   where x.org_id = p_org and x.slot = p_slot and x.generation = p_generation - 1
     and x.account_id = p_account and x.environment = p_environment;
  if not found then
    return query select 'none'::text, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  select c.final_credential_seq into v_final from public.account_custody c
   where c.org_id = p_org and c.plugin = 'whatsapp' and c.account_id = p_account
     and c.environment = p_environment;
  return query select 'ok'::text, w.generation, w.acked_seq, v_final;
end
$$;

revoke all on function public.whatsapp_credential_slot(uuid, text) from public, anon, authenticated;
revoke all on function public.whatsapp_credential_holder_ok(uuid, text, text, text, jsonb, bigint)
  from public, anon, authenticated;
revoke all on function public.whatsapp_credential_append(uuid, text, text, text, jsonb, bigint, jsonb)
  from public, anon, authenticated;
revoke all on function public.whatsapp_credential_put_key(uuid, text, text, text, jsonb, bigint, integer, bytea)
  from public, anon, authenticated;
revoke all on function public.whatsapp_credential_restore_source(uuid, text, text, text, jsonb, bigint)
  from public, anon, authenticated;
