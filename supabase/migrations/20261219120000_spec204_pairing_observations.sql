-- Spec 204 slice 2, steps 2.4 (S2-T4) and 2.5 (S2-T5): pairing and observation imports
-- scoped to one logical binding. minion-meta specs/204-gateway-replica-parity/spec.md,
-- "Logical Hub binding and pairing" and "Data homes, writers and FACES stop/restore".
--
-- Expand-only. Three nullable or defaulted columns on channel_pairing_requests, three new
-- tables, and a wider family check on gateway_family_cutover. The legacy pairing path
-- writes none of the new columns and reads none of the new tables. The scoped path runs
-- only for a workload identity (none is issued) and only while a family is `canonical`
-- (no cutover row exists, so every family is `incumbent`).
-- Undo: supabase/scripts/2026-12-19-spec204-pairing-observations-rollback.sql.
set local lock_timeout = '2s';
set local statement_timeout = '5s';

-- A pending request names its channel row, its code generation (a refresh issues a new
-- code and bumps it) and its original expiry. Legacy rows keep null channel_id and
-- expires_at until the scoped path adopts a row whose tenant matches its channel.
alter table public.channel_pairing_requests
  add column if not exists channel_id text references public.channels (id) on delete cascade,
  add column if not exists generation bigint not null default 1 check (generation >= 1),
  add column if not exists expires_at timestamptz;

-- One receipt per approved request generation. A retry under current authority returns it
-- without a second allowlist change.
create table if not exists public.channel_pairing_receipts (
  request_id  uuid not null,
  generation  bigint not null check (generation >= 1),
  org_id      uuid not null references public.organizations (id) on delete cascade,
  gateway_id  uuid not null references public.gateway (id) on delete cascade,
  channel_id  text not null references public.channels (id) on delete cascade,
  sender_id   text not null check (char_length(sender_id) between 1 and 200),
  approved_by uuid not null references public.gateway_workload_identity (id),
  approved_at timestamptz not null default now(),
  primary key (request_id, generation)
);

-- One verified source store per lineage. Its acknowledged position advances only past rows
-- the Hub holds; an unregistered lineage is refused.
create table if not exists public.org_observation_sources (
  org_id         uuid not null references public.organizations (id) on delete cascade,
  gateway_id     uuid not null references public.gateway (id) on delete cascade,
  source_lineage text not null check (source_lineage ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  verified_by    text not null check (char_length(verified_by) between 1 and 200),
  acked_row_id   bigint not null default 0 check (acked_row_id >= 0),
  updated_at     timestamptz not null default now(),
  primary key (org_id, gateway_id, source_lineage)
);

-- Legacy row IDs are unique within one source store only, so the lineage is part of the key.
create table if not exists public.org_agent_observations (
  org_id         uuid not null,
  gateway_id     uuid not null,
  source_lineage text not null,
  legacy_row_id  bigint not null check (legacy_row_id >= 1),
  agent_id       text not null check (agent_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  digest         text not null check (digest ~ '^[0-9a-f]{64}$'),
  observation    jsonb not null check (jsonb_typeof(observation) = 'object'),
  observed_at    timestamptz not null,
  imported_at    timestamptz not null default now(),
  primary key (org_id, gateway_id, source_lineage, legacy_row_id),
  foreign key (org_id, gateway_id, source_lineage)
    references public.org_observation_sources (org_id, gateway_id, source_lineage) on delete cascade
);

alter table public.gateway_family_cutover drop constraint if exists gateway_family_cutover_family_check;
alter table public.gateway_family_cutover add constraint gateway_family_cutover_family_check
  check (family in ('agents', 'cron', 'pairing', 'observations'));

do $$
declare t text;
begin
  foreach t in array array['channel_pairing_receipts', 'org_observation_sources',
    'org_agent_observations'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('drop policy if exists %I on public.%I', t || '_org_guc', t);
    execute format('create policy %I on public.%I using ((org_id)::text = current_setting(%L, true)) '
      'with check ((org_id)::text = current_setting(%L, true))', t || '_org_guc', t,
      'app.current_org_id', 'app.current_org_id');
  end loop;
end $$;
