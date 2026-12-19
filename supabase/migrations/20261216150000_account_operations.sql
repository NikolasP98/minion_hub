-- Spec 204 slice 3 step 3.6 (meta specs/204-gateway-replica-parity, item 7): the shared
-- operation record that makes a retried send return its stored outcome instead of sending
-- again (FR-05 dedupe), whichever replica the retry reaches.
--
-- States: queued (admitted, provably never handed to the provider), reserved (committed before
-- a forwarded dispatch), dispatched (committed before the provider call: the provider may have
-- it), settled, uncertain (never sent automatically, FR-04). Every write requires the current
-- custody holder at its generation. Nothing writes this table until a gateway turns custody on.
--
-- Undo: supabase/scripts/2026-12-16-account-operations-rollback.sql.

create table if not exists public.account_operations (
  org_id        uuid not null,
  plugin        text not null check (plugin in ('whatsapp', 'telegram')),
  account_id    text not null check (length(account_id) between 1 and 200),
  op_id         text not null check (op_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  environment   text not null check (environment in ('dev', 'prd')),
  generation    bigint not null check (generation >= 1),
  -- The verified principal: kind and id only (agent, schedule, webhook, hub or tenant user).
  principal     jsonb not null check (
    jsonb_typeof(principal) = 'object'
    and principal ->> 'kind' in ('tenant', 'agent', 'schedule', 'webhook', 'hub')
    and length(coalesce(principal ->> 'id', '')) between 1 and 200
  ),
  state         text not null check (state in ('queued', 'reserved', 'dispatched', 'settled', 'uncertain')),
  -- Admission order within the account, used by the successor to send queued rows in order.
  -- TODO(handoff): this is the Hub's upload clock, not the holder's admission order; carry
  -- the holder's journal sequence and order by it (review 864-m2). Ledger: meta
  -- proposals/2026-12-15-spec204-slice3-custody-open-items.md.
  admitted_at   timestamptz not null default now(),
  -- Provider outcome reference only (message id, error code); never message text.
  outcome       jsonb check (outcome is null or pg_column_size(outcome) <= 2048),
  updated_at    timestamptz not null default now(),
  -- DEV copies (Spec 199) and PRD never share a record.
  primary key (org_id, plugin, account_id, environment, op_id)
);
create index if not exists account_operations_queued
  on public.account_operations (org_id, plugin, account_id, environment, admitted_at)
  where state in ('queued', 'reserved', 'dispatched');

alter table public.account_operations enable row level security;
alter table public.account_operations force row level security;
revoke all on public.account_operations from public, anon, authenticated;

create or replace function public.account_operation_holder_ok(
  p_org uuid, p_plugin text, p_account text, p_environment text, p_holder jsonb, p_generation bigint
) returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.account_custody c
     where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
       and c.environment = p_environment and c.mode = 'managed'
       and c.state in ('held', 'draining') and c.generation = p_generation
       and c.isolation_proof_ref is null
       and public.account_custody_holder_valid(p_holder)
       and public.account_custody_is_holder(c, p_holder)
  )
$$;

-- Record a transition from the holder (its local journal upload, or synchronously for a
-- forwarded `reserved`). A new op_id may start as queued, reserved or dispatched. An existing
-- op_id moves only along the transitions listed in the function; settled and uncertain are
-- final. A retry of a known op_id returns the stored state and outcome and never resets it:
-- the caller must not send again.
-- Outcomes: recorded | exists | fenced | invalid.
create or replace function public.account_operation_record(
  p_org uuid, p_plugin text, p_account text, p_environment text, p_holder jsonb,
  p_generation bigint, p_op_id text, p_principal jsonb, p_state text, p_outcome jsonb
) returns table (outcome text, state text, generation bigint, result jsonb)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r public.account_operations;
begin
  if p_state not in ('queued', 'reserved', 'dispatched', 'settled', 'uncertain') then
    return query select 'invalid'::text, null::text, null::bigint, null::jsonb;
    return;
  end if;
  perform 1 from public.account_custody c
   where c.org_id = p_org and c.plugin = p_plugin and c.account_id = p_account
     and c.environment = p_environment
   for share;
  if not public.account_operation_holder_ok(p_org, p_plugin, p_account, p_environment, p_holder, p_generation) then
    return query select 'fenced'::text, null::text, null::bigint, null::jsonb;
    return;
  end if;

  select * into r from public.account_operations o
   where o.org_id = p_org and o.plugin = p_plugin and o.account_id = p_account
     and o.environment = p_environment and o.op_id = p_op_id
   for update;
  if not found then
    if p_state not in ('queued', 'reserved', 'dispatched') then
      return query select 'invalid'::text, null::text, null::bigint, null::jsonb;
      return;
    end if;
    begin
      insert into public.account_operations (
        org_id, plugin, account_id, op_id, environment, generation, principal, state, outcome
      ) values (
        p_org, p_plugin, p_account, p_op_id, p_environment, p_generation, p_principal, p_state, p_outcome
      ) on conflict do nothing;
    exception when check_violation then
      return query select 'invalid'::text, null::text, null::bigint, null::jsonb;
      return;
    end;
    if found then
      return query select 'recorded'::text, p_state, p_generation, p_outcome;
      return;
    end if;
    -- FOR UPDATE cannot lock a row that does not exist yet: a concurrent first record of this
    -- op_id (a retry racing a dropped response) won. Answer from its row (review 864-m1).
    select * into r from public.account_operations o
     where o.org_id = p_org and o.plugin = p_plugin and o.account_id = p_account
       and o.environment = p_environment and o.op_id = p_op_id;
    return query select 'exists'::text, r.state, r.generation, r.outcome;
    return;
  end if;

  if not (
    r.state not in ('settled', 'uncertain') and r.state <> p_state and (
      p_state = 'uncertain'
      -- graceful release: an undispatched forward of this generation goes back to queued
      or (p_state = 'queued' and r.state = 'reserved' and r.generation = p_generation)
      -- a queued row is taken by the current holder, possibly a successor
      or (p_state = 'reserved' and r.state = 'queued')
      or (p_state = 'dispatched' and r.state in ('queued', 'reserved') and r.generation = p_generation)
      or (p_state = 'settled' and r.state = 'dispatched' and r.generation = p_generation)
    )
  ) then
    return query select 'exists'::text, r.state, r.generation, r.outcome;
    return;
  end if;
  update public.account_operations o
     set state = p_state, outcome = coalesce(p_outcome, o.outcome), updated_at = now(),
         generation = case when p_state = 'reserved' then p_generation else o.generation end
   where o.org_id = p_org and o.plugin = p_plugin and o.account_id = p_account
     and o.environment = p_environment and o.op_id = p_op_id;
  return query select 'recorded'::text, p_state, case when p_state = 'reserved' then p_generation else r.generation end, coalesce(p_outcome, r.outcome);
end
$$;

-- The successor's first call after acquire (item 7, "On acquire"): every older-generation row
-- that was dispatched, or reserved with no proof of non-dispatch, becomes uncertain; queued
-- rows are returned in admission order with their stored principal, for the successor to
-- recheck the grant and send once under its own generation (moving each to reserved first).
create or replace function public.account_operations_take_over(
  p_org uuid, p_plugin text, p_account text, p_environment text, p_holder jsonb, p_generation bigint
) returns table (op_id text, principal jsonb, admitted_at timestamptz)
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if not public.account_operation_holder_ok(p_org, p_plugin, p_account, p_environment, p_holder, p_generation) then
    return;
  end if;
  -- TODO(handoff): a reserved row returns to queued when the complete residual journal from
  -- the recovery job (step 3.4) shows no dispatch; until then it is uncertain. See meta
  -- proposals/2026-12-15-spec204-slice3-custody-open-items.md.
  update public.account_operations o
     set state = 'uncertain', updated_at = now()
   where o.org_id = p_org and o.plugin = p_plugin and o.account_id = p_account
     and o.environment = p_environment and o.generation < p_generation
     and o.state in ('reserved', 'dispatched');
  return query
    select o.op_id, o.principal, o.admitted_at from public.account_operations o
     where o.org_id = p_org and o.plugin = p_plugin and o.account_id = p_account
       and o.environment = p_environment and o.state = 'queued'
     order by o.admitted_at, o.op_id;
end
$$;

revoke all on function public.account_operation_holder_ok(uuid, text, text, text, jsonb, bigint)
  from public, anon, authenticated;
revoke all on function public.account_operation_record(uuid, text, text, text, jsonb, bigint, text, jsonb, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.account_operations_take_over(uuid, text, text, text, jsonb, bigint)
  from public, anon, authenticated;
