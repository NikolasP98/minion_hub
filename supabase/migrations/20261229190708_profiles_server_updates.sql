-- Keep the profiles ACL and RLS policy catalog stable for notification worker admission.
-- All profile edits go through the service client or the owning database role.
create function public.require_profiles_server_update()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  if current_user <> 'service_role' and not exists (
    select 1
    from pg_catalog.pg_class
    where oid = tg_relid and pg_catalog.pg_get_userbyid(relowner) = current_user
  ) then
    raise exception using errcode = '42501', message = 'Profile updates require the Hub server';
  end if;
  return null;
end;
$$;

revoke all on function public.require_profiles_server_update() from public, anon, authenticated;

create trigger profiles_require_server_update
before update on public.profiles
for each statement execute function public.require_profiles_server_update();

alter table public.profiles enable always trigger profiles_require_server_update;
