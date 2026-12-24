-- Spec 208 W0. A committed switch change is a hint to re-read the scoped Hub state.
-- Undo: supabase/scripts/2026-12-20-plugin-org-disabled-changed-broadcast-rollback.sql.
create function public.hub_broadcast_plugin_org_disabled_changed()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  targets uuid[];
  org uuid;
begin
  if tg_op = 'UPDATE'
    and (new.disabled, new.org_id, new.gateway_id, new.plugin_id)
    is not distinct from (old.disabled, old.org_id, old.gateway_id, old.plugin_id) then
    return null;
  end if;
  if to_regclass('realtime.messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')) is null then
    return null;
  end if;

  if tg_op = 'DELETE' then
    targets := array[old.org_id];
  elsif tg_op = 'UPDATE' and old.org_id is distinct from new.org_id then
    targets := array[new.org_id, old.org_id];
  else
    targets := array[new.org_id];
  end if;

  foreach org in array targets loop
    if org is null then continue; end if;
    begin
      perform realtime.send(
        '{"version": 1}'::jsonb, 'plugins.changed',
        'org:' || org::text || ':crm-messages:v1:' || recipients.profile_id::text, true
      )
      from public.hub_crm_message_recipients(org, null) recipients;
    exception when others then
      raise warning 'plugins.changed publish failed for org %: %', org, sqlerrm;
    end;
  end loop;
  return null;
end;
$$;
--> statement-breakpoint
revoke all on function public.hub_broadcast_plugin_org_disabled_changed()
  from public, anon, authenticated, service_role;
--> statement-breakpoint
create trigger plugin_org_disabled_changed_broadcast
after insert or update or delete on public.plugin_org_disabled
for each row execute function public.hub_broadcast_plugin_org_disabled_changed();
--> statement-breakpoint
comment on function public.hub_broadcast_plugin_org_disabled_changed() is
  'Sends the versioned plugin switch hint to CRM-eligible profiles after a meaningful row change.';
