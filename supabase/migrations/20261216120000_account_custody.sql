-- Spec 204 slice 3 step 3.1: account custody (meta specs/204-gateway-replica-parity).
--
-- One row per provider account per deployment environment. The row says which Gateway
-- task instance may open the account's provider transport, under which generation.
-- `gateway_lease` keeps its release-channel role; this table is per account.
--
-- Every write goes through the functions below, which are single-row compare-and-set
-- operations on `generation`. The Hub custody route is their only caller. RLS on, no
-- policy and no grant leaves the data API roles nothing, as for whatsapp_number_claims.
--
-- Nothing writes this table until a Gateway runs with MINION_ACCOUNT_CUSTODY=1, so the
-- migration changes no current behavior: the claim route only refuses numbers that have
-- a `managed` custody row, and no such row exists until then.
--
-- Undo: supabase/scripts/2026-12-16-account-custody-rollback.sql.

create table if not exists public.account_custody (
  org_id              uuid not null,
  plugin              text not null check (plugin in ('whatsapp', 'telegram')),
  account_id          text not null check (char_length(btrim(account_id)) between 1 and 200),
  environment         text not null check (environment in ('dev', 'prd')),
  -- Canonical provider identity: E.164 digits for WhatsApp, the bot id for Telegram.
  provider_claim      text not null check (provider_claim ~ '^[0-9]{3,20}$'),
  -- `observe` rows (step 3.8) record the incumbent only: they gate nothing, move no claim
  -- and never make a number custody-managed.
  mode                text not null default 'managed' check (mode in ('observe', 'managed')),
  state               text not null
    check (state in ('held', 'draining', 'released', 'isolating', 'unavailable')),
  generation          bigint not null check (generation >= 1),
  holder_gateway_id   uuid references public.gateway(id) on delete set null,
  holder_node_id      text,
  holder_task_id      text,
  holder_container_id text,
  holder_boot_nonce   text,
  holder_release_id   text,
  holder_address      text,
  expires_at          timestamptz,
  final_credential_seq bigint,
  final_operation_seq  bigint,
  final_ledger_seq     bigint,
  isolation_proof_ref  text,
  updated_at          timestamptz not null default now(),
  primary key (org_id, plugin, account_id, environment),
  -- A held or draining row always names one complete task instance and a deadline.
  constraint account_custody_holder_complete check (
    state not in ('held', 'draining') or (
      holder_node_id is not null and holder_task_id is not null
      and holder_container_id is not null and holder_boot_nonce is not null
      and expires_at is not null
    )
  )
);

-- One provider identity opens under one account key per environment, so a DEV copy and the
-- PRD account for one number coexist (Spec 199), and two PRD keys for one number cannot.
create unique index if not exists account_custody_provider_claim_env
  on public.account_custody (plugin, provider_claim, environment);

comment on table public.account_custody is
  'Spec 204 slice 3: which Gateway task instance holds each provider account, under which generation. Written only by the account_custody_* functions.';

alter table public.account_custody enable row level security;
alter table public.account_custody force row level security;
revoke all on public.account_custody from public, anon, authenticated;

-- Holder identity: Swarm node, task and container IDs plus a per-boot nonce. Two tasks that
-- run one slot number never present the same tuple.
create or replace function public.account_custody_holder_valid(p_holder jsonb)
returns boolean
language sql
immutable
as $$
  select coalesce(
    jsonb_typeof(p_holder) = 'object'
    and (select bool_and(
           jsonb_typeof(p_holder -> k) = 'string'
           and char_length(p_holder ->> k) between 1 and 200
         ) from unnest(array['node', 'task', 'container', 'nonce']) as k),
    false)
$$;

create or replace function public.account_custody_is_holder(
  r public.account_custody,
  p_holder jsonb
) returns boolean
language sql
immutable
as $$
  select r.holder_node_id = p_holder ->> 'node'
     and r.holder_task_id = p_holder ->> 'task'
     and r.holder_container_id = p_holder ->> 'container'
     and r.holder_boot_nonce = p_holder ->> 'nonce'
$$;

-- Acquire: a first acquire (expected generation 0) inserts generation 1. A later acquire
-- wins only against a `released` row at exactly the expected generation, and advances it by
-- one. An expired `held` row is never acquired here: forced recovery (step 3.4) needs an
-- isolation proof first. A WhatsApp PRD acquire moves the primary number claim in the same
-- transaction, and refuses when a holder outside custody (the incumbent) has the claim.
--
-- Outcomes: acquired | held | observe | stale_generation | claim_conflict | invalid.
create or replace function public.account_custody_acquire(
  p_org uuid,
  p_plugin text,
  p_account text,
  p_environment text,
  p_claim text,
  p_gateway uuid,
  p_holder jsonb,
  p_expected_generation bigint,
  p_ttl_seconds integer
) returns table (outcome text, generation bigint)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r public.account_custody;
  moves_claim boolean := p_plugin = 'whatsapp' and p_environment = 'prd';
  claim_row record;
begin
  if not public.account_custody_holder_valid(p_holder)
     or p_ttl_seconds not between 5 and 600
     or p_expected_generation is null or p_expected_generation < 0 then
    return query select 'invalid'::text, null::bigint;
    return;
  end if;

  if moves_claim then
    -- Serialize every acquire for this number, then refuse a claim held outside custody.
    perform pg_advisory_xact_lock(hashtextextended('account_custody:wa:' || p_claim, 0));
    select c.gateway_id, c.account_id into claim_row
      from public.whatsapp_number_claims c where c.number = p_claim for update;
    -- The claim may move only when it is absent or owned by custody (a managed PRD row for
    -- the number whose holder the claim names). A claim on the caller's own gateway row is
    -- not enough: every task of one gateway shares that row, so an unflagged incumbent task
    -- would keep its live socket while this task opened a second one (review 860-M1). The
    -- incumbent hands over explicitly by releasing its claim first.
    if found
       and not exists (
         select 1 from public.account_custody c
          where c.plugin = 'whatsapp' and c.environment = 'prd' and c.mode = 'managed'
            and c.provider_claim = p_claim and c.account_id = claim_row.account_id
            and c.holder_gateway_id = claim_row.gateway_id
       ) then
      return query select 'claim_conflict'::text, null::bigint;
      return;
    end if;
  end if;

  if p_expected_generation = 0 then
    insert into public.account_custody as c (
      org_id, plugin, account_id, environment, provider_claim, mode, state, generation,
      holder_gateway_id, holder_node_id, holder_task_id, holder_container_id,
      holder_boot_nonce, holder_release_id, holder_address, expires_at
    ) values (
      p_org, p_plugin, p_account, p_environment, p_claim, 'managed', 'held', 1,
      p_gateway, p_holder ->> 'node', p_holder ->> 'task', p_holder ->> 'container',
      p_holder ->> 'nonce', p_holder ->> 'release', p_holder ->> 'address',
      now() + make_interval(secs => p_ttl_seconds)
    )
    on conflict do nothing
    returning c.* into r;
    if found then
      if moves_claim then
        insert into public.whatsapp_number_claims (number, gateway_id, account_id)
        values (p_claim, p_gateway, p_account)
        on conflict (number) do nothing;
      end if;
      return query select 'acquired'::text, r.generation;
      return;
    end if;
  end if;

  select * into r from public.account_custody c
   where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
     and c.environment = p_environment
   for update;
  if not found then
    -- No row under this key, so another account key holds the provider identity.
    return query select 'claim_conflict'::text, null::bigint;
    return;
  end if;
  if r.mode = 'observe' then
    return query select 'observe'::text, r.generation;
    return;
  end if;
  if r.state <> 'released' then
    return query select 'held'::text, r.generation;
    return;
  end if;
  if r.generation <> p_expected_generation then
    return query select 'stale_generation'::text, r.generation;
    return;
  end if;
  if r.provider_claim <> p_claim then
    if exists (select 1 from public.account_custody c
                where c.plugin = p_plugin and c.provider_claim = p_claim
                  and c.environment = p_environment) then
      return query select 'claim_conflict'::text, null::bigint;
      return;
    end if;
  end if;

  update public.account_custody c set
    provider_claim = p_claim,
    state = 'held',
    generation = r.generation + 1,
    holder_gateway_id = p_gateway,
    holder_node_id = p_holder ->> 'node',
    holder_task_id = p_holder ->> 'task',
    holder_container_id = p_holder ->> 'container',
    holder_boot_nonce = p_holder ->> 'nonce',
    holder_release_id = p_holder ->> 'release',
    holder_address = p_holder ->> 'address',
    expires_at = now() + make_interval(secs => p_ttl_seconds),
    -- final_*_seq keep the previous holder's release positions: the successor's restore
    -- rule compares the replica watermark with them. The next release overwrites them.
    isolation_proof_ref = null,
    updated_at = now()
  where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
    and c.environment = p_environment and c.generation = r.generation
  returning c.* into r;
  if moves_claim then
    insert into public.whatsapp_number_claims (number, gateway_id, account_id)
    values (p_claim, p_gateway, p_account)
    on conflict (number) do update
      set gateway_id = excluded.gateway_id, account_id = excluded.account_id, claimed_at = now();
  end if;
  return query select 'acquired'::text, r.generation;
end
$$;

-- Renew: only the same task instance at the same generation, with no isolation proof
-- recorded. This is also how a holder that kept running through a Hub outage renews after
-- `expires_at`: any other instance is refused, and acquire never takes an expired `held`
-- row. Outcomes: renewed | refused.
create or replace function public.account_custody_renew(
  p_org uuid,
  p_plugin text,
  p_account text,
  p_environment text,
  p_holder jsonb,
  p_generation bigint,
  p_ttl_seconds integer
) returns table (outcome text, expires_at timestamptz)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r public.account_custody;
begin
  if not public.account_custody_holder_valid(p_holder) or p_ttl_seconds not between 5 and 600 then
    return query select 'refused'::text, null::timestamptz;
    return;
  end if;
  select * into r from public.account_custody c
   where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
     and c.environment = p_environment
   for update;
  if not found or r.mode <> 'managed' or r.generation <> p_generation
     or r.state not in ('held', 'draining') or r.isolation_proof_ref is not null
     or not public.account_custody_is_holder(r, p_holder) then
    return query select 'refused'::text, null::timestamptz;
    return;
  end if;
  update public.account_custody c
     set expires_at = now() + make_interval(secs => p_ttl_seconds), updated_at = now()
   where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
     and c.environment = p_environment
  returning c.* into r;
  return query select 'renewed'::text, r.expires_at;
end
$$;

-- Release: the holder hands the account back at its current generation with its final
-- sequences. The generation stays; the next acquire advances it. Outcomes: released | refused.
create or replace function public.account_custody_release(
  p_org uuid,
  p_plugin text,
  p_account text,
  p_environment text,
  p_holder jsonb,
  p_generation bigint,
  p_final jsonb
) returns table (outcome text)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r public.account_custody;
begin
  select * into r from public.account_custody c
   where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
     and c.environment = p_environment
   for update;
  if not found or r.mode <> 'managed' or r.generation <> p_generation
     or r.state not in ('held', 'draining') or r.isolation_proof_ref is not null
     or not public.account_custody_holder_valid(p_holder)
     or not public.account_custody_is_holder(r, p_holder) then
    return query select 'refused'::text;
    return;
  end if;
  update public.account_custody c set
    state = 'released',
    expires_at = null,
    final_credential_seq = (p_final ->> 'credential')::bigint,
    final_operation_seq = (p_final ->> 'operation')::bigint,
    final_ledger_seq = (p_final ->> 'ledger')::bigint,
    updated_at = now()
  where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
    and c.environment = p_environment;
  return query select 'released'::text;
end
$$;

-- Accounts a ready replica may be offered (spec item 4): `released` managed rows only. An
-- expired `held` row is never offered; it needs forced recovery with an isolation proof.
-- Placement itself (fewest accounts on the target release, never an older release) is
-- account_custody_place in migration 20261216140000 (step 3.3).
create or replace function public.account_custody_available(p_environment text)
returns table (org_id uuid, plugin text, account_id text, generation bigint)
language sql
stable
set search_path = public, pg_temp
as $$
  select c.org_id, c.plugin, c.account_id, c.generation
    from public.account_custody c
   where c.environment = p_environment and c.mode = 'managed' and c.state = 'released'
   order by c.org_id, c.plugin, c.account_id
$$;

revoke all on function public.account_custody_holder_valid(jsonb) from public, anon, authenticated;
revoke all on function public.account_custody_is_holder(public.account_custody, jsonb)
  from public, anon, authenticated;
revoke all on function public.account_custody_acquire(uuid, text, text, text, text, uuid, jsonb, bigint, integer)
  from public, anon, authenticated;
revoke all on function public.account_custody_renew(uuid, text, text, text, jsonb, bigint, integer)
  from public, anon, authenticated;
revoke all on function public.account_custody_release(uuid, text, text, text, jsonb, bigint, jsonb)
  from public, anon, authenticated;
revoke all on function public.account_custody_available(text) from public, anon, authenticated;
