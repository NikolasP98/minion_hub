-- Spec 204 slice 2, step 2.2 (S2-T2): one logical Gateway binding served by
-- interchangeable replicas. minion-meta specs/204-gateway-replica-parity/spec.md,
-- "Logical Hub binding and pairing" and "Data homes, writers and FACES stop/restore".
--
-- Expand-only. Six new tables and ten deferred constraint triggers on five tables. No
-- existing row, column or constraint changes. Nothing reads the new tables until a
-- workload identity exists, and none is created here; existing gateway tokens and
-- the legacy hydration response are unchanged.
-- Undo: supabase/scripts/2026-12-15-spec204-logical-binding-rollback.sql. Dropping
-- only the triggers (its first block) is the safe partial rollback: nothing reads the
-- tables until a workload identity is issued.
--
-- The triggers bump gateway_org_revision once per changed row of an org's channels,
-- channel bindings, plugin activation, agent runtime or cron jobs, deletes included.
-- They are DEFERRABLE INITIALLY DEFERRED: the bump runs at commit, after every row
-- lock the transaction needs is held, still inside the same transaction, so a
-- revision can only follow a committed change. A plain AFTER ROW trigger took the
-- revision row lock mid-transaction and deadlocked (40P01) a channel import against a
-- concurrent single-channel edit. Updates that change no projected column do not bump.
-- Caveat: one transaction that changes rows of several orgs takes their revision rows
-- at commit; two such transactions touching the same orgs in opposite order can still
-- deadlock. Today's cross-org backfill commits per statement, so nothing does this.
--
-- All tables: RLS enabled and forced, no grant; the org-keyed ones carry the house
-- org policy. The trigger function is SECURITY DEFINER so ordinary channel writers
-- (app_ledger under the org GUC included) keep working without a grant.
set local lock_timeout = '2s';
set local statement_timeout = '5s';

-- A replica's bearer, hashed. Many rows may name one gateway.id: that row is the
-- logical binding both replicas serve.
create table if not exists public.gateway_workload_identity (
  id           uuid primary key default gen_random_uuid(),
  gateway_id   uuid not null references public.gateway(id) on delete cascade,
  label        text not null check (label ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  token_sha256 text not null unique check (token_sha256 ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz not null default now(),
  revoked_at   timestamptz,
  unique (gateway_id, label)
);

-- Which logical binding an org's agents and jobs live on. Written by an operator or
-- the cutover, never inferred from the health lease.
create table if not exists public.org_binding_placement (
  org_id     uuid not null references public.organizations(id) on delete cascade,
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  placed_at  timestamptz not null default now(),
  placed_by  text not null check (char_length(placed_by) between 1 and 200),
  primary key (org_id, gateway_id)
);

-- One committed revision per logical binding and org.
create table if not exists public.gateway_org_revision (
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  org_id     uuid not null,
  revision   bigint not null check (revision >= 1),
  updated_at timestamptz not null default now(),
  primary key (gateway_id, org_id)
);

-- The named-writer switch per logical binding and family.
create table if not exists public.gateway_family_cutover (
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  family     text not null check (family in ('agents', 'cron')),
  mode       text not null default 'incumbent' check (mode in ('incumbent', 'held', 'canonical')),
  revision   bigint not null default 1 check (revision >= 1),
  updated_at timestamptz not null default now(),
  primary key (gateway_id, family)
);

-- Org-scoped agent runtime: two orgs may use the same agent id on one binding.
create table if not exists public.org_agent_runtime (
  org_id     uuid not null references public.organizations(id) on delete cascade,
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  agent_id   text not null check (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  policy     jsonb not null default '{}'::jsonb check (jsonb_typeof(policy) = 'object'),
  updated_at timestamptz not null default now(),
  primary key (org_id, gateway_id, agent_id)
);

-- Org-scoped cron jobs: two orgs may use the same job id on one binding.
create table if not exists public.org_cron_jobs (
  org_id     uuid not null references public.organizations(id) on delete cascade,
  gateway_id uuid not null references public.gateway(id) on delete cascade,
  job_id     text not null check (job_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  agent_id   text not null check (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  schedule   text not null check (char_length(schedule) between 1 and 200),
  enabled    boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (org_id, gateway_id, job_id)
);

do $$
declare t text;
begin
  foreach t in array array['gateway_workload_identity', 'org_binding_placement',
    'gateway_org_revision', 'gateway_family_cutover', 'org_agent_runtime', 'org_cron_jobs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
  end loop;
end $$;

-- The house org policy on the org-keyed tables (rls-coverage gate). It grants nothing by
-- itself: no tenant or browser role has a table grant here.
do $$
declare t text;
begin
  foreach t in array array['org_binding_placement', 'gateway_org_revision',
    'org_agent_runtime', 'org_cron_jobs'] loop
    execute format('drop policy if exists %I on public.%I', t || '_org_guc', t);
    execute format('create policy %I on public.%I using ((org_id)::text = current_setting(%L, true)) '
      'with check ((org_id)::text = current_setting(%L, true))', t || '_org_guc', t,
      'app.current_org_id', 'app.current_org_id');
  end loop;
end $$;

create or replace function public.spec204_bump_org_revision(p_gateway uuid, p_org uuid)
returns void language sql security definer set search_path = pg_catalog, public as $$
  insert into public.gateway_org_revision (gateway_id, org_id, revision)
  select p_gateway, p_org, 1
  where p_gateway is not null and p_org is not null
    and exists (select 1 from public.gateway where id = p_gateway)
  on conflict (gateway_id, org_id) do update
    set revision = public.gateway_org_revision.revision + 1, updated_at = now();
$$;
revoke all on function public.spec204_bump_org_revision(uuid, uuid) from public, anon, authenticated;

-- One trigger function for every scoped table: bump the old and the new scope.
create or replace function public.spec204_org_revision_trigger()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  old_gateway uuid; old_org uuid; new_gateway uuid; new_org uuid;
begin
  if tg_table_name = 'channels' then
    if tg_op <> 'INSERT' then old_gateway := old.gateway_id; old_org := old.tenant_id; end if;
    if tg_op <> 'DELETE' then new_gateway := new.gateway_id; new_org := new.tenant_id; end if;
  elsif tg_table_name = 'channel_bindings' then
    -- A binding names its channel; its gateway is the channel's. A cascade from a
    -- deleted channel finds no row, and the channel trigger already bumped.
    if tg_op <> 'INSERT' then
      old_org := old.tenant_id;
      select gateway_id into old_gateway from public.channels where id = old.channel_id;
    end if;
    if tg_op <> 'DELETE' then
      new_org := new.tenant_id;
      select gateway_id into new_gateway from public.channels where id = new.channel_id;
    end if;
  else
    -- plugin_org_disabled, org_agent_runtime and org_cron_jobs carry org_id and gateway_id.
    if tg_op <> 'INSERT' then old_gateway := old.gateway_id; old_org := old.org_id; end if;
    if tg_op <> 'DELETE' then new_gateway := new.gateway_id; new_org := new.org_id; end if;
  end if;
  perform public.spec204_bump_org_revision(new_gateway, new_org);
  if old_gateway is distinct from new_gateway or old_org is distinct from new_org then
    perform public.spec204_bump_org_revision(old_gateway, old_org);
  end if;
  return null;
end $$;
revoke all on function public.spec204_org_revision_trigger() from public, anon, authenticated;

-- Per table: inserts and deletes always bump; an update bumps only when a column the
-- Gateway receives (or the row's scope) changes, so heartbeats and no-op upserts do not.
do $$
declare
  spec text[];
  watched constant text[][] := array[
    ['channels', 'tenant_id, gateway_id, type, account_id, enabled, replies, allow_from, '
      'group_allow_from, require_mention, settings, auth_ref, owner_profile_id'],
    ['channel_bindings', 'tenant_id, channel_id, match_kind, match_peer, agent_id'],
    ['plugin_org_disabled', 'org_id, gateway_id, plugin_id, disabled'],
    ['org_agent_runtime', 'org_id, gateway_id, agent_id, policy'],
    ['org_cron_jobs', 'org_id, gateway_id, job_id, agent_id, schedule, enabled']];
  old_cols text; new_cols text;
begin
  foreach spec slice 1 in array watched loop
    old_cols := regexp_replace(spec[2], '([a-z_]+)', 'old.\1', 'g');
    new_cols := regexp_replace(spec[2], '([a-z_]+)', 'new.\1', 'g');
    execute format('drop trigger if exists spec204_org_revision on public.%I', spec[1]);
    execute format('drop trigger if exists spec204_org_revision_upd on public.%I', spec[1]);
    execute format('create constraint trigger spec204_org_revision after insert or delete '
      'on public.%I deferrable initially deferred for each row '
      'execute function public.spec204_org_revision_trigger()', spec[1]);
    execute format('create constraint trigger spec204_org_revision_upd after update '
      'on public.%I deferrable initially deferred for each row when ((%s) is distinct from (%s)) '
      'execute function public.spec204_org_revision_trigger()', spec[1], old_cols, new_cols);
  end loop;
end $$;
