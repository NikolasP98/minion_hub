-- Spec 163 slice 2. A committed module switch sends `modules.changed`
-- {"version": 1} so an open CRM contact page hides POS-owned content at once
-- and rechecks through its authorized load. The hint is never authorization.
--
-- Expand-only: one function and one trigger, no table or column change.
-- Undo: supabase/scripts/2026-12-12-app-modules-changed-broadcast-rollback.sql.
--
-- Routing reuses the committed-message topic and its join policy
-- (20261209120000): one private topic per CRM-eligible profile. Only those
-- profiles can open a contact page, and only they can join that topic.
create function public.hub_broadcast_app_modules_changed()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  org text := case when tg_op = 'DELETE' then old.org_id else new.org_id end;
begin
  if tg_op = 'UPDATE' and new.enabled is not distinct from old.enabled
    and new.org_id is not distinct from old.org_id
    and new.module_id is not distinct from old.module_id then
    return null;
  end if;
  if org is null or org !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    or to_regclass('realtime.messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')) is null then
    return null;
  end if;

  -- A failed publish must never undo the module write. The next focus or
  -- reconnect refresh on the page still rechecks.
  begin
    perform realtime.send(
      '{"version": 1}'::jsonb, 'modules.changed',
      'org:' || org || ':crm-messages:v1:' || recipients.profile_id::text, true
    )
    from public.hub_crm_message_recipients(org::uuid, null) recipients;
  exception when others then
    raise warning 'modules.changed publish failed for org %: %', org, sqlerrm;
  end;
  return null;
end;
$$;

revoke all on function public.hub_broadcast_app_modules_changed()
  from public, anon, authenticated, service_role;

create trigger app_modules_changed_broadcast
after insert or update or delete on public.app_modules
for each row execute function public.hub_broadcast_app_modules_changed();

comment on function public.hub_broadcast_app_modules_changed() is
  'Sends modules.changed {version:1} to each CRM-eligible profile of the written organization. Skips unchanged rows; a publish failure only logs a warning.';
