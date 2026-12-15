-- Spec 204 slice 2, step 2.2 (S2-T2): one logical Gateway binding served by
-- interchangeable replicas. minion-meta specs/204-gateway-replica-parity/spec.md,
-- "Logical Hub binding and pairing" and "Data homes, writers and FACES stop/restore".
--
-- Expand-only. Five new tables and four row triggers on existing tables. No
-- existing row, column or constraint changes. Nothing reads the new tables until a
-- workload identity exists, and none is created here; existing gateway tokens and
-- the legacy hydration response are unchanged.
-- The triggers bump gateway_org_revision in the same transaction as each change to
-- an org's channels, channel bindings, plugin activation, agent runtime or cron jobs,
-- deletes included, so a revision can only follow a committed change.
-- All tables: RLS enabled and forced, no grant; the org-keyed ones carry the house org policy. Only the bypass role reads or writes
-- them; the trigger function is SECURITY DEFINER so ordinary channel writers keep
-- working without a grant.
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
  foreach t in array array['gateway_workload_identity', 'gateway_org_revision',
    'gateway_family_cutover', 'org_agent_runtime', 'org_cron_jobs'] loop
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
  foreach t in array array['gateway_org_revision', 'org_agent_runtime', 'org_cron_jobs'] loop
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

do $$
declare t text;
begin
  foreach t in array array['channels', 'channel_bindings', 'plugin_org_disabled',
    'org_agent_runtime', 'org_cron_jobs'] loop
    execute format('drop trigger if exists spec204_org_revision on public.%I', t);
    execute format('create trigger spec204_org_revision after insert or update or delete on public.%I '
      'for each row execute function public.spec204_org_revision_trigger()', t);
  end loop;
end $$;
