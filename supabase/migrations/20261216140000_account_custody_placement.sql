-- Spec 204 slice 3 step 3.3 (meta specs/204-gateway-replica-parity): placement and drain.
--
-- Placement (spec item 4): a replica may take an account only when it is ready, not draining
-- and runs the target release. The target is recorded by the update controller when it starts
-- an update or a rollback (review R3-m2), never inferred from the most recently booted
-- process. With no target recorded, placement offers nothing: merging changes nothing.
--
-- Drain (item 11): the holder moves its row from `held` to `draining` before it stops
-- admission; `account_custody_release` already accepts a draining row.
--
-- Undo: supabase/scripts/2026-12-16-account-custody-placement-rollback.sql.

create table if not exists public.account_custody_target_release (
  environment text primary key check (environment in ('dev', 'prd')),
  release_id  text not null check (length(release_id) between 1 and 200),
  recorded_at timestamptz not null default now()
);

-- Replicas that asked for placement recently. Only placement reads it, to find the eligible
-- replica holding the fewest accounts. Every read and write is scoped to the caller's org, so
-- one org's gateway can neither register replicas that starve another org's placement nor
-- touch another org's replica rows. TODO(handoff): the holder identity is self-reported until
-- each task boot has its own Spec 200 machine credential; see meta
-- proposals/2026-12-15-spec204-slice3-custody-open-items.md.
create table if not exists public.account_custody_replicas (
  environment         text not null check (environment in ('dev', 'prd')),
  holder_task_id      text not null,
  holder_boot_nonce   text not null,
  holder_node_id      text not null,
  holder_container_id text not null,
  org_id              uuid not null,
  release_id          text,
  draining            boolean not null default false,
  last_seen           timestamptz not null default now(),
  primary key (org_id, environment, holder_task_id, holder_boot_nonce)
);

alter table public.account_custody_target_release enable row level security;
alter table public.account_custody_target_release force row level security;
alter table public.account_custody_replicas enable row level security;
alter table public.account_custody_replicas force row level security;
revoke all on public.account_custody_target_release from public, anon, authenticated;
revoke all on public.account_custody_replicas from public, anon, authenticated;

-- Only the update controller calls this (step 3.4 wires its identity; until then nothing does).
create or replace function public.account_custody_set_target_release(
  p_environment text,
  p_release_id text
) returns void
language sql
set search_path = public, pg_temp
as $$
  insert into public.account_custody_target_release (environment, release_id)
  values (p_environment, p_release_id)
  on conflict (environment) do update
    set release_id = excluded.release_id, recorded_at = now()
$$;

-- Offer at most one released account of the caller's org to the caller. The caller must be
-- ready, not draining, on the target release, and hold no more accounts than any other live
-- eligible replica of that release. There is no rebalancing within a release: a held account
-- is never offered, so a rollout moves each account at most once. Two replicas tied on the
-- fewest accounts may both be offered one row; the generation compare-and-set in acquire
-- lets exactly one of them take it.
create or replace function public.account_custody_place(
  p_org uuid,
  p_environment text,
  p_holder jsonb,
  p_ready boolean,
  p_draining boolean
) returns table (plugin text, account_id text, provider_claim text, generation bigint)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_target text;
  v_release text := p_holder ->> 'release';
  v_mine bigint;
  v_min_other bigint;
begin
  if not public.account_custody_holder_valid(p_holder) or p_environment not in ('dev', 'prd') then
    return;
  end if;
  delete from public.account_custody_replicas x
   where x.org_id = p_org and x.last_seen < now() - interval '1 hour';
  insert into public.account_custody_replicas as x (
    environment, holder_task_id, holder_boot_nonce, holder_node_id, holder_container_id,
    org_id, release_id, draining, last_seen
  ) values (
    p_environment, p_holder ->> 'task', p_holder ->> 'nonce', p_holder ->> 'node',
    p_holder ->> 'container', p_org, v_release, coalesce(p_draining, true), now()
  )
  on conflict (org_id, environment, holder_task_id, holder_boot_nonce) do update
    set draining = x.draining or excluded.draining, release_id = excluded.release_id,
        last_seen = now();

  if not coalesce(p_ready, false) or coalesce(p_draining, true) then
    return;
  end if;
  -- A replica that once reported draining stays draining for this boot.
  if exists (
    select 1 from public.account_custody_replicas x
     where x.org_id = p_org and x.environment = p_environment
       and x.holder_task_id = p_holder ->> 'task'
       and x.holder_boot_nonce = p_holder ->> 'nonce' and x.draining
  ) then
    return;
  end if;
  select t.release_id into v_target
    from public.account_custody_target_release t where t.environment = p_environment;
  if v_target is null or v_release is distinct from v_target then
    return;
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('account_custody:place:' || p_org::text || ':' || p_environment, 0));
  -- TODO(handoff): both counts are per org (one org per gateway token today), so a replica
  -- serving many orgs can look least loaded to each (review 862-m3). Count across orgs once
  -- the pool binding lands; ledger: meta proposals/2026-12-15-spec204-slice3-custody-open-items.md item 1.
  select count(*) into v_mine from public.account_custody c
   where c.org_id = p_org and c.environment = p_environment and c.mode = 'managed'
     and c.state in ('held', 'draining')
     and c.holder_task_id = p_holder ->> 'task' and c.holder_boot_nonce = p_holder ->> 'nonce';
  select min(n) into v_min_other from (
    select (
      select count(*) from public.account_custody c
       where c.org_id = p_org and c.environment = p_environment and c.mode = 'managed'
         and c.state in ('held', 'draining')
         and c.holder_task_id = x.holder_task_id and c.holder_boot_nonce = x.holder_boot_nonce
    ) as n
      from public.account_custody_replicas x
     where x.org_id = p_org and x.environment = p_environment and not x.draining
       and x.release_id = v_target
       and x.last_seen > now() - interval '30 seconds'
       and not (x.holder_task_id = p_holder ->> 'task'
                and x.holder_boot_nonce = p_holder ->> 'nonce')
  ) others;
  if v_min_other is not null and v_mine > v_min_other then
    return;
  end if;

  return query
    select c.plugin, c.account_id, c.provider_claim, c.generation
      from public.account_custody c
     where c.org_id = p_org and c.environment = p_environment and c.mode = 'managed'
       and c.state = 'released'
     order by c.updated_at, c.plugin, c.account_id
     limit 1;
end
$$;

-- held -> draining for the current holder at its generation. Idempotent for a draining row.
create or replace function public.account_custody_drain(
  p_org uuid,
  p_plugin text,
  p_account text,
  p_environment text,
  p_holder jsonb,
  p_generation bigint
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
  update public.account_custody c set state = 'draining', updated_at = now()
   where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
     and c.environment = p_environment;
  return query select 'draining'::text;
end
$$;

-- Spec item 4: once the update controller records a target release, only a replica on that
-- release may acquire. The target row is read FOR SHARE in the acquire's own transaction, so a
-- concurrent set_target_release waits for this acquire or is seen by it (review 862-m2).
-- Outcomes: account_custody_acquire's, plus not_target_release.
create or replace function public.account_custody_acquire_on_target(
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
  v_target text;
begin
  select t.release_id into v_target from public.account_custody_target_release t
   where t.environment = p_environment for share;
  if v_target is not null and v_target is distinct from p_holder ->> 'release' then
    return query select 'not_target_release'::text, null::bigint;
    return;
  end if;
  return query select a.outcome, a.generation from public.account_custody_acquire(
    p_org, p_plugin, p_account, p_environment, p_claim, p_gateway, p_holder,
    p_expected_generation, p_ttl_seconds) a;
end
$$;

revoke all on function public.account_custody_set_target_release(text, text)
  from public, anon, authenticated;
revoke all on function public.account_custody_place(uuid, text, jsonb, boolean, boolean)
  from public, anon, authenticated;
revoke all on function public.account_custody_drain(uuid, text, text, text, jsonb, bigint)
  from public, anon, authenticated;
revoke all on function public.account_custody_acquire_on_target(uuid, text, text, text, text, uuid, jsonb, bigint, integer)
  from public, anon, authenticated;
