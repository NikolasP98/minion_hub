-- Spec 203 S1: retain the decided destination and the identity that was
-- already authorised to see the old history. Keep repair metadata private.
set local lock_timeout = '2s';
set local statement_timeout = '5s';

create table if not exists public.whatsapp_s1_repair_decisions (
  org_id text not null,
  account_id text not null,
  channel text not null default 'whatsapp' check (channel = 'whatsapp'),
  old_chat_id text not null,
  phone_chat_id text not null,
  status text not null check (status in ('deferred', 'moving', 'paused', 'complete')),
  old_identity_id uuid,
  old_contact_id uuid,
  old_owner_id uuid,
  phone_identity_id uuid,
  phone_contact_id uuid,
  phone_owner_id uuid,
  attempt_revision bigint not null,
  rows_moved bigint not null default 0 check (rows_moved >= 0),
  updated_at timestamptz not null default now(),
  primary key (org_id, account_id, channel, old_chat_id)
);

create index if not exists whatsapp_s1_repair_decisions_destination_idx
  on public.whatsapp_s1_repair_decisions (org_id, account_id, channel, phone_chat_id);

create index if not exists whatsapp_s1_repair_decisions_owner_idx
  on public.whatsapp_s1_repair_decisions (org_id, old_contact_id)
  where rows_moved > 0 and old_contact_id is not null;

alter table public.whatsapp_s1_repair_decisions enable row level security;
alter table public.whatsapp_s1_repair_decisions force row level security;
revoke all on public.whatsapp_s1_repair_decisions from public, anon, authenticated, app_ledger;
grant select, insert, update on public.whatsapp_s1_repair_decisions to app_ledger;
drop policy if exists whatsapp_s1_repair_decisions_org_guc on public.whatsapp_s1_repair_decisions;
create policy whatsapp_s1_repair_decisions_org_guc
  on public.whatsapp_s1_repair_decisions
  using (org_id = current_setting('app.current_org_id', true))
  with check (org_id = current_setting('app.current_org_id', true));

-- Use the same fence even when no CRM identity row yet exists.
create or replace function public.lock_whatsapp_s1_crm_addresses(p_org text, p_addresses text[])
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_address text;
begin
  if p_org is distinct from current_setting('app.current_org_id', true)
      and current_user = 'app_ledger' then
    raise exception 'CRM fence scope mismatch' using errcode = '42501';
  end if;
  for v_address in select distinct address collate "C"
    from unnest(p_addresses) entries(address)
    where address is not null
    order by address collate "C"
  loop
    perform pg_advisory_xact_lock(hashtextextended(
      jsonb_build_array('whatsapp-s1-crm-address', p_org, 'whatsapp', v_address)::text,
      0
    ));
  end loop;
end;
$$;

revoke all on function public.lock_whatsapp_s1_crm_addresses(text,text[]) from public, anon, authenticated;
grant execute on function public.lock_whatsapp_s1_crm_addresses(text,text[]) to app_ledger;

create or replace function public.whatsapp_s1_fence_crm_identity()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    if new.channel = 'whatsapp' then
      perform public.lock_whatsapp_s1_crm_addresses(new.org_id, array[new.external_id]);
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    if old.channel = 'whatsapp' then
      perform public.lock_whatsapp_s1_crm_addresses(old.org_id, array[old.external_id]);
    end if;
    return old;
  end if;

  if new.org_id = old.org_id then
    perform public.lock_whatsapp_s1_crm_addresses(old.org_id, array[
      case when old.channel = 'whatsapp' then old.external_id end,
      case when new.channel = 'whatsapp' then new.external_id end
    ]);
  else
    -- Privileged data maintenance may move identities between organisations.
    -- Take both fences in organisation order in that case.
    if old.org_id collate "C" < new.org_id collate "C" then
      perform public.lock_whatsapp_s1_crm_addresses(old.org_id,
        array[case when old.channel = 'whatsapp' then old.external_id end]);
      perform public.lock_whatsapp_s1_crm_addresses(new.org_id,
        array[case when new.channel = 'whatsapp' then new.external_id end]);
    else
      perform public.lock_whatsapp_s1_crm_addresses(new.org_id,
        array[case when new.channel = 'whatsapp' then new.external_id end]);
      perform public.lock_whatsapp_s1_crm_addresses(old.org_id,
        array[case when old.channel = 'whatsapp' then old.external_id end]);
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.whatsapp_s1_fence_crm_identity() from public, anon, authenticated;
drop trigger if exists whatsapp_s1_crm_identity_fence on public.crm_contact_identities;
create trigger whatsapp_s1_crm_identity_fence
  before insert or update of org_id, channel, external_id, contact_id or delete
  on public.crm_contact_identities for each row
  execute function public.whatsapp_s1_fence_crm_identity();

-- Unmoved messages retain the existing exact join. Moved rows can match only
-- the pinned identity, and only as long as its current contact and owner agree.
-- Neither a replacement identity nor an identity newly added at the phone
-- address can inherit the moved rows.
create or replace view public.messages_for_crm_history with (security_invoker = true) as
select i.contact_id, m.*
from public.crm_contact_identities i
join public.messages m on m.org_id = i.org_id and m.channel = i.channel and m.chat_id = i.external_id
where not exists (
  select 1 from public.whatsapp_s1_action_chat_keys original
  where original.org_id = m.org_id and original.message_id = m.id
)
union all
select i.contact_id, m.*
from public.whatsapp_s1_repair_decisions d
join public.crm_contact_identities i
  on i.org_id = d.org_id and i.channel = d.channel and i.external_id = d.old_chat_id
  and i.id = d.old_identity_id and i.contact_id = d.old_contact_id
join public.crm_contacts c
  on c.org_id = i.org_id and c.id = i.contact_id and c.deleted_at is null
  and c.owner_id is not distinct from d.old_owner_id
join public.messages m
  on m.org_id = d.org_id and m.channel = d.channel and m.account_id = d.account_id
  and m.chat_id = d.phone_chat_id
join public.whatsapp_s1_action_chat_keys original
  on original.org_id = m.org_id and original.message_id = m.id
  and original.original_chat_id = d.old_chat_id;

revoke all on public.messages_for_crm_history from public, anon, authenticated;
grant select on public.messages_for_crm_history to app_ledger;

create or replace view public.crm_contact_stats with (security_invoker = true) as
select m.contact_id, m.org_id, count(*) as message_count,
  count(*) filter (where m.direction = 'inbound') as inbound_count,
  count(*) filter (where m.direction = 'outbound') as outbound_count,
  count(distinct m.channel) as channels_used,
  min(coalesce(m.occurred_at, m.created_at)) as first_contact_at,
  max(coalesce(m.occurred_at, m.created_at)) as last_contact_at
from public.messages_for_crm_history m
where m.is_bot is not true
group by m.contact_id, m.org_id;

create or replace view public.crm_contact_timeline with (security_invoker = true) as
select m.contact_id, m.org_id, 'message'::text as kind, m.direction, m.channel,
  m.content as body, m.agent_id, m.metadata as data,
  coalesce(m.occurred_at, m.created_at) as occurred_at, m.id as source_id, m.client_id
from public.messages_for_crm_history m
union all
select a.contact_id, a.org_id, a.kind, null::text, null::text, a.body, null::text,
  a.data, a.occurred_at, a.id, null::text
from public.crm_activities a;

create or replace function public.crm_rebuild_contact_activity(p_contact_ids uuid[])
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  rebuilt integer := 0;
begin
  if p_contact_ids is null or cardinality(p_contact_ids) = 0 then
    return 0;
  end if;

  insert into public.crm_contact_activity_stats (
    contact_id, org_id, message_count, inbound_count, outbound_count,
    channels_used, first_contact_at, last_contact_at,
    last_inbound_at, last_outbound_at, updated_at
  )
  select c.id,
         c.org_id,
         count(m.id)::bigint,
         count(m.id) filter (where m.direction = 'inbound')::bigint,
         count(m.id) filter (where m.direction = 'outbound')::bigint,
         count(distinct m.channel) filter (where m.id is not null)::integer,
         min(coalesce(m.occurred_at, m.created_at)),
         max(coalesce(m.occurred_at, m.created_at)),
         max(coalesce(m.occurred_at, m.created_at)) filter (where m.direction = 'inbound'),
         max(coalesce(m.occurred_at, m.created_at)) filter (where m.direction = 'outbound'),
         now()
  from public.crm_contacts c
  left join public.messages_for_crm_history m
    on m.org_id = c.org_id and m.contact_id = c.id and m.is_bot is not true
  where c.id = any(p_contact_ids)
  group by c.id, c.org_id
  on conflict (contact_id) do update set
    org_id = excluded.org_id,
    message_count = excluded.message_count,
    inbound_count = excluded.inbound_count,
    outbound_count = excluded.outbound_count,
    channels_used = excluded.channels_used,
    first_contact_at = excluded.first_contact_at,
    last_contact_at = excluded.last_contact_at,
    last_inbound_at = excluded.last_inbound_at,
    last_outbound_at = excluded.last_outbound_at,
    updated_at = excluded.updated_at;

  get diagnostics rebuilt = row_count;
  return rebuilt;
end;
$$;

-- Keep the hot insert path incremental, using the same carriers as a cold rebuild.
create or replace function public.crm_contact_activity_on_message_insert()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.is_bot is true then
    return new;
  end if;

  insert into public.crm_contact_activity_stats (
    contact_id, org_id, message_count, inbound_count, outbound_count,
    channels_used, first_contact_at, last_contact_at,
    last_inbound_at, last_outbound_at, updated_at
  )
  select carrier.contact_id,
         carrier.org_id,
         1,
         case when new.direction = 'inbound' then 1 else 0 end,
         case when new.direction = 'outbound' then 1 else 0 end,
         1,
         coalesce(new.occurred_at, new.created_at),
         coalesce(new.occurred_at, new.created_at),
         case when new.direction = 'inbound' then coalesce(new.occurred_at, new.created_at) end,
         case when new.direction = 'outbound' then coalesce(new.occurred_at, new.created_at) end,
         now()
  from public.messages_for_crm_history carrier
  where carrier.org_id = new.org_id and carrier.id = new.id
  on conflict (contact_id) do update set
    message_count = crm_contact_activity_stats.message_count + 1,
    inbound_count = crm_contact_activity_stats.inbound_count
      + case when new.direction = 'inbound' then 1 else 0 end,
    outbound_count = crm_contact_activity_stats.outbound_count
      + case when new.direction = 'outbound' then 1 else 0 end,
    channels_used = crm_contact_activity_stats.channels_used + case when not exists (
      select 1
      from public.messages_for_crm_history m2
      where m2.org_id = new.org_id
        and m2.contact_id = crm_contact_activity_stats.contact_id
        and m2.channel = new.channel
        and m2.id <> new.id
        and m2.is_bot is not true
    ) then 1 else 0 end,
    first_contact_at = least(
      crm_contact_activity_stats.first_contact_at,
      coalesce(new.occurred_at, new.created_at)
    ),
    last_contact_at = greatest(
      crm_contact_activity_stats.last_contact_at,
      coalesce(new.occurred_at, new.created_at)
    ),
    last_inbound_at = case when new.direction = 'inbound' then greatest(
      crm_contact_activity_stats.last_inbound_at,
      coalesce(new.occurred_at, new.created_at)
    ) else crm_contact_activity_stats.last_inbound_at end,
    last_outbound_at = case when new.direction = 'outbound' then greatest(
      crm_contact_activity_stats.last_outbound_at,
      coalesce(new.occurred_at, new.created_at)
    ) else crm_contact_activity_stats.last_outbound_at end,
    updated_at = now();

  return new;
end;
$$;

-- For a changed or deleted row include old candidate contacts from both
-- addresses. The action key can already be gone on a cascading delete.
-- Rebuild applies the current identity/owner check before counting any row.
create or replace function public.crm_contact_activity_on_message_change()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  affected uuid[];
  updated_contact_ids uuid[];
begin
  select array_agg(contact_id) into affected
  from (
    select i.contact_id
    from public.crm_contact_identities i
    where i.org_id = old.org_id and i.channel = old.channel and i.external_id = old.chat_id
    union
    select d.old_contact_id
    from public.whatsapp_s1_repair_decisions d
    where d.org_id = old.org_id and d.channel = old.channel and d.account_id = old.account_id
      and d.phone_chat_id = old.chat_id and d.rows_moved > 0 and d.old_contact_id is not null
  ) old_candidates;

  if tg_op = 'DELETE' then
    perform public.crm_rebuild_contact_activity(affected);
    return old;
  end if;

  select array_agg(m.contact_id) into updated_contact_ids
  from public.messages_for_crm_history m
  where m.org_id = new.org_id and m.id = new.id;
  select array_agg(distinct contact_id) into affected
  from unnest(affected || updated_contact_ids) contacts(contact_id);
  perform public.crm_rebuild_contact_activity(affected);
  return new;
end;
$$;

drop trigger if exists crm_contact_activity_message_change on public.messages;
create trigger crm_contact_activity_message_change
after update of org_id, channel, account_id, chat_id, direction, is_bot, occurred_at, created_at or delete
on public.messages
for each row execute function public.crm_contact_activity_on_message_change();

-- A new owner cannot see the moved history. Rebuild the cached aggregate in
-- the same transaction when its stable owner is reassigned or retired.
create or replace function public.whatsapp_s1_refresh_crm_owner()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if (old.owner_id, old.deleted_at) is distinct from (new.owner_id, new.deleted_at)
    and exists (
      select 1 from public.whatsapp_s1_repair_decisions d
      where d.org_id = new.org_id and d.old_contact_id = new.id and d.rows_moved > 0
    ) then
    perform public.crm_rebuild_contact_activity(array[new.id]);
  end if;
  return new;
end;
$$;

revoke all on function public.whatsapp_s1_refresh_crm_owner() from public, anon, authenticated;
drop trigger if exists whatsapp_s1_crm_owner_refresh on public.crm_contacts;
create trigger whatsapp_s1_crm_owner_refresh
  after update of owner_id, deleted_at on public.crm_contacts for each row
  execute function public.whatsapp_s1_refresh_crm_owner();
