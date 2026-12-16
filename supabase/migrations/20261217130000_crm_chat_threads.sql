-- Hub load speed F3 (meta spec 205): precomputed inbox threads.
--
-- The omnichat dock's conversation list (`listRecentConversations`, messages.service.ts) groups
-- the whole org's message ledger on every open: 1.16 s mean over 486 production calls. This
-- table keeps one row per (org, channel, chat) up to date on message insert, like
-- crm_contact_activity_stats (20260825100000). The ledger stays the source of truth: every
-- column is defined by `crm_chat_threads_rebuild` below, which also repairs any thread.
--
-- Columns (ties broken by message id, newest first):
--   last_at          max(occurred_at) over the thread (the list order)
--   text_*           latest message with non-empty content (the snippet)
--   named_*          latest inbound message with a sender name (the counterparty)
--   last_outbound_at max(occurred_at) of our messages
--   unread_count     inbound messages after our last reply (all inbound when we never replied)
--
-- Concurrency: every writer of a thread row first takes a transaction advisory lock on the
-- thread key. Inserts lock their keys in sorted order (statement trigger), so two batch
-- inserts cannot deadlock on each other. The batched backfill only TRIES the locks and retries
-- skipped threads one per transaction, so it never waits while holding another thread.
--
-- Production rollout: this file only adds objects (brief lock on messages to create the
-- triggers, bounded by the runner's 5 s lock_timeout). The Hub keeps the old query until
-- crm_chat_threads_state.backfilled_at is set. On a small ledger (fresh/QA/CI) the backfill
-- runs here; on production run, outside a transaction, after the deploy:
--   psql "$DB" -c "set lock_timeout = '2s'" -c "call public.crm_chat_threads_backfill(500)"
-- It commits per batch, resumes safely and is idempotent.
-- Undo: supabase/scripts/2026-12-17-crm-chat-threads-rollback.sql.
create table if not exists public.crm_chat_threads (
  org_id           text not null,
  channel          text not null,
  chat_id          text not null,
  last_at          timestamptz,
  message_count    bigint not null default 0,
  text_message_id  uuid,
  text_at          timestamptz,
  account_id       text,
  is_group         boolean,
  direction        text,
  content          text,
  named_message_id uuid,
  named_at         timestamptz,
  sender_name      text,
  sender_handle    text,
  last_outbound_at timestamptz,
  unread_count     bigint not null default 0,
  updated_at       timestamptz not null default now(),
  primary key (org_id, channel, chat_id)
);
--> statement-breakpoint
create index if not exists crm_chat_threads_org_last_idx
  on public.crm_chat_threads (org_id, last_at desc nulls last, channel, chat_id);
--> statement-breakpoint
grant select, insert, update, delete on public.crm_chat_threads to app_ledger;
--> statement-breakpoint
alter table public.crm_chat_threads enable row level security;
--> statement-breakpoint
alter table public.crm_chat_threads force row level security;
--> statement-breakpoint
drop policy if exists crm_chat_threads_org_guc on public.crm_chat_threads;
--> statement-breakpoint
create policy crm_chat_threads_org_guc on public.crm_chat_threads
  for all using (org_id = current_setting('app.current_org_id', true))
          with check (org_id = current_setting('app.current_org_id', true));
--> statement-breakpoint

-- One row: when the backfill finished. Until then the Hub reads the ledger as before.
create table if not exists public.crm_chat_threads_state (
  id            smallint primary key default 1 check (id = 1),
  backfilled_at timestamptz
);
--> statement-breakpoint
alter table public.crm_chat_threads_state enable row level security;
--> statement-breakpoint
drop policy if exists crm_chat_threads_state_read on public.crm_chat_threads_state;
--> statement-breakpoint
create policy crm_chat_threads_state_read on public.crm_chat_threads_state for select using (true);
--> statement-breakpoint
revoke all on public.crm_chat_threads_state from anon, authenticated;
--> statement-breakpoint
grant select on public.crm_chat_threads_state to app_ledger, service_role;
--> statement-breakpoint

create or replace function public.crm_chat_thread_lock_key(p_org text, p_channel text, p_chat text)
returns bigint
language sql
immutable
as $$ select hashtextextended(p_org || '/' || p_channel || '/' || p_chat, 205) $$;
--> statement-breakpoint

-- (a_at, a_id) sorts before (b_at, b_id) under "occurred_at desc nulls last, id desc".
create or replace function public.crm_chat_thread_later(
  a_at timestamptz, a_id uuid, b_at timestamptz, b_id uuid
)
returns boolean
language sql
immutable
as $$
  select case
    when b_id is null then true
    when a_at is null and b_at is not null then false
    when a_at is not null and b_at is null then true
    when a_at = b_at or (a_at is null and b_at is null) then a_id > b_id
    else a_at > b_at
  end
$$;
--> statement-breakpoint

-- Exact rebuild of the given threads of one org from the ledger; drops rows whose thread has
-- no message left. Callers hold the threads' advisory locks. Like the other helpers it keeps
-- the default EXECUTE grant: triggers call it as whichever role writes messages, under RLS.
create or replace function public.crm_chat_threads_rebuild(
  p_org text, p_channels text[], p_chats text[]
)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  rebuilt integer;
begin
  if p_channels is null or cardinality(p_channels) = 0 then
    return 0;
  end if;

  with k as (
    select distinct u.channel, u.chat_id
    from unnest(p_channels, p_chats) as u(channel, chat_id)
    where u.chat_id is not null
  ),
  agg as (
    select k.channel, k.chat_id,
           max(m.occurred_at) as last_at,
           count(*)::bigint as message_count,
           max(m.occurred_at) filter (where m.direction = 'outbound') as last_out
    from k
    join public.messages m
      on m.org_id = p_org and m.channel = k.channel and m.chat_id = k.chat_id
    group by k.channel, k.chat_id
  )
  insert into public.crm_chat_threads as t (
    org_id, channel, chat_id, last_at, message_count,
    text_message_id, text_at, account_id, is_group, direction, content,
    named_message_id, named_at, sender_name, sender_handle,
    last_outbound_at, unread_count, updated_at
  )
  select p_org, a.channel, a.chat_id, a.last_at, a.message_count,
         tx.id, tx.occurred_at, tx.account_id, tx.is_group, tx.direction, tx.content,
         nm.id, nm.occurred_at, nm.sender_name, nm.sender_handle,
         a.last_out, u.n, now()
  from agg a
  left join lateral (
    select m.id, m.occurred_at, m.account_id, m.is_group, m.direction, m.content
    from public.messages m
    where m.org_id = p_org and m.channel = a.channel and m.chat_id = a.chat_id
      and m.content is not null and m.content <> ''
    order by m.occurred_at desc nulls last, m.id desc
    limit 1
  ) tx on true
  left join lateral (
    select m.id, m.occurred_at, m.sender_name, m.sender_handle
    from public.messages m
    where m.org_id = p_org and m.channel = a.channel and m.chat_id = a.chat_id
      and m.direction = 'inbound' and m.sender_name is not null
    order by m.occurred_at desc nulls last, m.id desc
    limit 1
  ) nm on true
  cross join lateral (
    select count(*)::bigint as n
    from public.messages m
    where m.org_id = p_org and m.channel = a.channel and m.chat_id = a.chat_id
      and m.direction = 'inbound'
      and (a.last_out is null or m.occurred_at > a.last_out)
  ) u
  on conflict (org_id, channel, chat_id) do update set
    last_at = excluded.last_at,
    message_count = excluded.message_count,
    text_message_id = excluded.text_message_id,
    text_at = excluded.text_at,
    account_id = excluded.account_id,
    is_group = excluded.is_group,
    direction = excluded.direction,
    content = excluded.content,
    named_message_id = excluded.named_message_id,
    named_at = excluded.named_at,
    sender_name = excluded.sender_name,
    sender_handle = excluded.sender_handle,
    last_outbound_at = excluded.last_outbound_at,
    unread_count = excluded.unread_count,
    updated_at = excluded.updated_at;
  get diagnostics rebuilt = row_count;

  delete from public.crm_chat_threads t
  using unnest(p_channels, p_chats) as u(channel, chat_id)
  where t.org_id = p_org and t.channel = u.channel and t.chat_id = u.chat_id
    and not exists (
      select 1 from public.messages m
      where m.org_id = p_org and m.channel = u.channel and m.chat_id = u.chat_id
    );

  return rebuilt;
end;
$$;
--> statement-breakpoint

-- O(1) update of one thread for one new message (the caller holds the thread's lock and
-- recounts unread_count afterwards when the message is ours).
create or replace function public.crm_chat_threads_apply(r public.messages)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  has_text boolean := r.content is not null and r.content <> '';
  named boolean := r.direction = 'inbound' and r.sender_name is not null;
begin
  insert into public.crm_chat_threads as t (
    org_id, channel, chat_id, last_at, message_count,
    text_message_id, text_at, account_id, is_group, direction, content,
    named_message_id, named_at, sender_name, sender_handle,
    last_outbound_at, unread_count, updated_at
  ) values (
    r.org_id, r.channel, r.chat_id, r.occurred_at, 1,
    case when has_text then r.id end, case when has_text then r.occurred_at end,
    case when has_text then r.account_id end, case when has_text then r.is_group end,
    case when has_text then r.direction end, case when has_text then r.content end,
    case when named then r.id end, case when named then r.occurred_at end,
    case when named then r.sender_name end, case when named then r.sender_handle end,
    case when r.direction = 'outbound' then r.occurred_at end,
    case when r.direction = 'inbound' then 1 else 0 end,
    now()
  )
  on conflict (org_id, channel, chat_id) do update set
    last_at = greatest(t.last_at, r.occurred_at),
    message_count = t.message_count + 1,
    text_message_id = case when has_text and public.crm_chat_thread_later(r.occurred_at, r.id, t.text_at, t.text_message_id)
                           then r.id else t.text_message_id end,
    text_at = case when has_text and public.crm_chat_thread_later(r.occurred_at, r.id, t.text_at, t.text_message_id)
                   then r.occurred_at else t.text_at end,
    account_id = case when has_text and public.crm_chat_thread_later(r.occurred_at, r.id, t.text_at, t.text_message_id)
                      then r.account_id else t.account_id end,
    is_group = case when has_text and public.crm_chat_thread_later(r.occurred_at, r.id, t.text_at, t.text_message_id)
                    then r.is_group else t.is_group end,
    direction = case when has_text and public.crm_chat_thread_later(r.occurred_at, r.id, t.text_at, t.text_message_id)
                     then r.direction else t.direction end,
    content = case when has_text and public.crm_chat_thread_later(r.occurred_at, r.id, t.text_at, t.text_message_id)
                   then r.content else t.content end,
    named_message_id = case when named and public.crm_chat_thread_later(r.occurred_at, r.id, t.named_at, t.named_message_id)
                            then r.id else t.named_message_id end,
    named_at = case when named and public.crm_chat_thread_later(r.occurred_at, r.id, t.named_at, t.named_message_id)
                    then r.occurred_at else t.named_at end,
    sender_name = case when named and public.crm_chat_thread_later(r.occurred_at, r.id, t.named_at, t.named_message_id)
                       then r.sender_name else t.sender_name end,
    sender_handle = case when named and public.crm_chat_thread_later(r.occurred_at, r.id, t.named_at, t.named_message_id)
                         then r.sender_handle else t.sender_handle end,
    last_outbound_at = case when r.direction = 'outbound' then greatest(t.last_outbound_at, r.occurred_at)
                            else t.last_outbound_at end,
    -- An outbound row can move last_outbound_at; the caller then recounts the thread once,
    -- after the whole statement, so rows of the same INSERT are never counted twice.
    unread_count = case
      when r.direction = 'inbound' and (t.last_outbound_at is null or r.occurred_at > t.last_outbound_at)
        then t.unread_count + 1
      else t.unread_count
    end,
    updated_at = now();
end;
$$;
--> statement-breakpoint

create or replace function public.crm_chat_threads_on_message_insert()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  lock_key bigint;
  r public.messages;
begin
  for lock_key in
    select distinct public.crm_chat_thread_lock_key(i.org_id, i.channel, i.chat_id)
    from inserted i where i.chat_id is not null order by 1
  loop
    perform pg_advisory_xact_lock(lock_key);
  end loop;
  for r in
    select * from inserted i where i.chat_id is not null
    order by i.org_id, i.channel, i.chat_id, i.occurred_at nulls first, i.id
  loop
    perform public.crm_chat_threads_apply(r);
  end loop;
  -- Our messages reset the unread count: recount those threads from the ledger (normally an
  -- empty range: the reply is the newest message).
  update public.crm_chat_threads t
     set unread_count = (
       select count(*) from public.messages m
       where m.org_id = t.org_id and m.channel = t.channel and m.chat_id = t.chat_id
         and m.direction = 'inbound'
         and (t.last_outbound_at is null or m.occurred_at > t.last_outbound_at))
    from (select distinct i.org_id, i.channel, i.chat_id from inserted i
          where i.chat_id is not null and i.direction = 'outbound' and i.occurred_at is not null) k
   where t.org_id = k.org_id and t.channel = k.channel and t.chat_id = k.chat_id;
  return null;
end;
$$;
--> statement-breakpoint

create or replace function public.crm_chat_threads_on_message_change()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  k record;
begin
  for k in
    select distinct x.org_id, x.channel, x.chat_id,
           public.crm_chat_thread_lock_key(x.org_id, x.channel, x.chat_id) as lock_key
    from (
      select old.org_id, old.channel, old.chat_id
      union all
      select new.org_id, new.channel, new.chat_id where tg_op = 'UPDATE'
    ) x
    where x.chat_id is not null
    order by lock_key
  loop
    perform pg_advisory_xact_lock(k.lock_key);
    perform public.crm_chat_threads_rebuild(k.org_id, array[k.channel], array[k.chat_id]);
  end loop;
  return null;
end;
$$;
--> statement-breakpoint

drop trigger if exists crm_chat_threads_message_insert on public.messages;
--> statement-breakpoint
create trigger crm_chat_threads_message_insert
after insert on public.messages
referencing new table as inserted
for each statement execute function public.crm_chat_threads_on_message_insert();
--> statement-breakpoint
drop trigger if exists crm_chat_threads_message_change on public.messages;
--> statement-breakpoint
create trigger crm_chat_threads_message_change
after update of org_id, channel, chat_id, direction, content, occurred_at,
                sender_name, sender_handle, account_id, is_group
   or delete
on public.messages
for each row execute function public.crm_chat_threads_on_message_change();
--> statement-breakpoint

-- Batched backfill for large ledgers. CALL it outside a transaction block: it commits after
-- every batch of p_batch threads, so it never holds a long lock and resumes after interruption.
-- No SET clause: a procedure that commits cannot have one, so every name is schema-qualified.
create or replace procedure public.crm_chat_threads_backfill(p_batch integer default 500)
language plpgsql
as $$
declare
  v_org text;
  cur_channel text;
  cur_chat text;
  b_channels text[];
  b_chats text[];
  got_channels text[];
  got_chats text[];
  skip_orgs text[] := '{}';
  skip_channels text[] := '{}';
  skip_chats text[] := '{}';
  i integer;
begin
  for v_org in select o.org_id from (select distinct org_id from public.messages) o order by 1 loop
    cur_channel := '';
    cur_chat := '';
    loop
      select array_agg(b.channel order by b.channel, b.chat_id),
             array_agg(b.chat_id order by b.channel, b.chat_id)
        into b_channels, b_chats
      from (
        select distinct m.channel, m.chat_id
        from public.messages m
        where m.org_id = v_org and m.chat_id is not null
          and (m.channel, m.chat_id) > (cur_channel, cur_chat)
        order by m.channel, m.chat_id
        limit greatest(1, least(p_batch, 5000))
      ) b;
      exit when b_channels is null;
      cur_channel := b_channels[cardinality(b_channels)];
      cur_chat := b_chats[cardinality(b_chats)];
      got_channels := '{}';
      got_chats := '{}';
      for i in 1 .. cardinality(b_channels) loop
        if pg_try_advisory_xact_lock(public.crm_chat_thread_lock_key(v_org, b_channels[i], b_chats[i])) then
          got_channels := got_channels || b_channels[i];
          got_chats := got_chats || b_chats[i];
        else
          skip_orgs := skip_orgs || v_org;
          skip_channels := skip_channels || b_channels[i];
          skip_chats := skip_chats || b_chats[i];
        end if;
      end loop;
      perform public.crm_chat_threads_rebuild(v_org, got_channels, got_chats);
      commit;
    end loop;
  end loop;

  -- Threads busy during their batch: one per transaction, so waiting holds nothing else.
  for i in 1 .. coalesce(cardinality(skip_orgs), 0) loop
    perform pg_advisory_xact_lock(public.crm_chat_thread_lock_key(skip_orgs[i], skip_channels[i], skip_chats[i]));
    perform public.crm_chat_threads_rebuild(skip_orgs[i], array[skip_channels[i]], array[skip_chats[i]]);
    commit;
  end loop;

  insert into public.crm_chat_threads_state (id, backfilled_at) values (1, now())
  on conflict (id) do update set backfilled_at = excluded.backfilled_at;
  commit;
end;
$$;
--> statement-breakpoint
revoke all on procedure public.crm_chat_threads_backfill(integer) from public;
--> statement-breakpoint

-- Small ledgers (fresh installs, QA, CI) backfill right here: the triggers above already hold
-- messages against writes for this transaction, so the result is exact. Production's ledger is
-- far above the bound and uses the CALL above instead.
do $$
declare
  v_org text;
  channels text[];
  chats text[];
begin
  if (select count(*) from (select 1 from public.messages limit 50001) s) > 50000 then
    return;
  end if;
  for v_org in select distinct org_id from public.messages loop
    select array_agg(k.channel), array_agg(k.chat_id) into channels, chats
    from (select distinct channel, chat_id from public.messages
          where org_id = v_org and chat_id is not null) k;
    perform public.crm_chat_threads_rebuild(v_org, channels, chats);
  end loop;
  insert into public.crm_chat_threads_state (id, backfilled_at) values (1, now())
  on conflict (id) do update set backfilled_at = excluded.backfilled_at;
end $$;
