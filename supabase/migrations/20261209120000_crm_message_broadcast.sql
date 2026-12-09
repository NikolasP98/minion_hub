-- An event is an empty invalidation, not a row delivery. Keep one routing
-- predicate for both joining and publishing: Realtime caches join permission,
-- so publishing on an org-wide topic cannot enforce a later role revocation.
create function public.hub_crm_message_recipients(p_org uuid, p_profile uuid)
returns table (profile_id uuid)
language sql stable security definer set search_path = ''
as $$
  select m.profile_id
  from public.organization_members m
  join public.organizations o on o.id = m.organization_id
  join public.profiles p on p.id = m.profile_id
  where m.organization_id = p_org
    and (p_profile is null or m.profile_id = p_profile)
    and o.status = 'active'
    and not p.deletion_pending
    and (o.role_model = 'legacy' or
         (o.role_model = 'organization' and nullif(o.default_role_key, '') is not null))
    and (p.role = 'admin' or exists (
      select 1
      from (
        select a.role_key
        from public.member_roles a
        where a.org_id = p_org and a.profile_id = m.profile_id
          and (o.role_model = 'legacy' or (
            left(a.role_key, 7) = 'custom-' and exists (
              select 1 from public.org_roles r
              where r.org_id = p_org::text and r.key = a.role_key
            )
          ))
        union all
        select case m.role when 'owner' then 'owner' when 'admin' then 'admin'
          when 'member' then 'manager' else 'viewer' end
        where o.role_model = 'legacy' and not exists (
          select 1 from public.member_roles a
          where a.org_id = p_org and a.profile_id = m.profile_id
        )
      ) effective
      left join public.permission_rules r
        on r.org_id = p_org and r.role_key = effective.role_key and r.module = 'crm'
      where coalesce(r.can_view, effective.role_key in ('owner', 'admin', 'manager', 'staff', 'viewer'))
    ));
$$;
revoke all on function public.hub_crm_message_recipients(uuid, uuid)
  from public, anon, authenticated, service_role;

-- No caller-supplied identity. Only the authenticated profile's own topic
-- can pass. The audience function itself is not a browser-facing RPC.
create function public.hub_crm_message_topic_allowed()
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare
  topic text := realtime.topic();
  viewer uuid := auth.uid();
  org text := split_part(topic, ':', 2);
begin
  if viewer is null or org is null
    or org !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    or topic is distinct from 'org:' || org || ':crm-messages:v1:' || viewer::text then
    return false;
  end if;

  return exists (
    select 1 from public.hub_crm_message_recipients(org::uuid, viewer)
  );
end;
$$;
revoke all on function public.hub_crm_message_topic_allowed()
  from public, anon, authenticated, service_role;
grant execute on function public.hub_crm_message_topic_allowed() to authenticated;

-- Some Hub test databases omit Realtime. When its table exists, always install
-- the CRM policy, even if a baseline did not carry the legacy policy.
do $$ begin
  if to_regclass('realtime.messages') is not null then
    drop policy if exists org_members_receive_hub_broadcasts on realtime.messages;
    create policy crm_readers_receive_hub_message_broadcasts on realtime.messages
    for select to authenticated
    using (extension = 'broadcast' and (select public.hub_crm_message_topic_allowed()));
  end if;
end $$;

-- A restored baseline may own the legacy function under a different role.
-- Replace its trigger on public.messages without modifying the old function.
create function public.hub_broadcast_crm_message_committed()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare org uuid;
begin
  if to_regclass('realtime.messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')) is null then
    return null;
  end if;

  -- An empty transition table also covers ON CONFLICT retries that only updated
  -- rows. Batch inserts select the audience once per inserted organization.
  for org in
    select distinct org_id::uuid
    from crm_committed_messages
    where org_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  loop
    perform realtime.send(
      '{}'::jsonb, 'message.committed',
      'org:' || org::text || ':crm-messages:v1:' || recipients.profile_id::text, true
    )
    from public.hub_crm_message_recipients(org, null) recipients;
  end loop;
  return null;
end;
$$;

revoke all on function public.hub_broadcast_crm_message_committed()
  from public, anon, authenticated, service_role;

create or replace trigger messages_realtime_broadcast
after insert on public.messages
referencing new table as crm_committed_messages
for each statement execute function public.hub_broadcast_crm_message_committed();

comment on function public.hub_broadcast_crm_message_committed() is
  'Sends an empty private invalidation only to profiles eligible to view CRM in each inserted organization.';
