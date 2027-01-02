-- Draft consolidated Item 272 / RBAC-02 permissions change.
-- Release requires approved reader compatibility and verified Hub and cron publishers.
revoke all on public.app_notifications, public.app_notification_reads, public.app_releases
  from public, anon, authenticated;
revoke all on public.app_releases from app_ledger;
grant select on public.app_releases to app_ledger;

-- Table REVOKE does not cover column-level ACLs.
do $$
declare
  target regclass;
  columns text;
begin
  foreach target in array array['public.app_releases'::regclass,
      'public.app_notifications'::regclass, 'public.app_notification_reads'::regclass] loop
    select string_agg(quote_ident(attname), ', ' order by attnum) into columns
      from pg_attribute where attrelid = target and attnum > 0 and not attisdropped;
    execute format('revoke all privileges (%s) on table %s from public, anon, authenticated', columns, target);
    if target = 'public.app_releases'::regclass then
      execute format('revoke all privileges (%s) on table %s from app_ledger', columns, target);
    end if;
  end loop;
end $$;

drop policy app_notifications_org_guc on public.app_notifications;
create policy app_notifications_org_guc on public.app_notifications
  for all to app_ledger
  using (org_id = current_setting('app.current_org_id', true))
  with check (
    org_id = current_setting('app.current_org_id', true)
    and (dedupe_key is null or dedupe_key not like 'release:%')
  );

create policy app_notifications_global_read on public.app_notifications
  for select to app_ledger using (scope = 'global');

-- Accept both the original policy and the exact previously applied RBAC-02 state.
drop policy app_releases_readable_by_any_member on public.app_releases;
drop policy if exists app_releases_server_writer on public.app_releases;
create policy app_releases_readable_by_any_member on public.app_releases
  for select to app_ledger using (true);

-- Abort the atomic migration on residual authority. Never edit shared role memberships.
do $$
declare
  target regclass;
  entry record;
begin
  if (select count(*) from pg_policy where polrelid = 'public.app_releases'::regclass) <> 1
    or (select count(*) from pg_policy where polrelid = 'public.app_notifications'::regclass) <> 2
    or (select count(*) from pg_policy where polrelid = 'public.app_notification_reads'::regclass) <> 1
    or not exists (select 1 from pg_policy
      where polrelid = 'public.app_notification_reads'::regclass
        and polname = 'app_notification_reads_profile_guc') then
    raise exception 'item 272: unexpected publishing policies; reconcile the migration inventory before retrying';
  end if;
  foreach target in array array['public.app_releases'::regclass,
      'public.app_notifications'::regclass, 'public.app_notification_reads'::regclass] loop
    if not (select relrowsecurity and relforcerowsecurity from pg_class where oid = target) then
      raise exception 'item 272: expected ENABLE and FORCE RLS on %', target;
    end if;
    for entry in
      with recursive reachable(actor, roleid) as (
        select oid, oid from pg_roles where rolname in ('anon', 'authenticated', 'app_ledger')
        union
        select r.actor, m.roleid from reachable r join pg_auth_members m on m.member = r.roleid
      )
      select actor.rolname as actor, role.oid, role.rolname, role.rolsuper, role.rolbypassrls
        from reachable r
        join pg_roles actor on actor.oid = r.actor
        join pg_roles role on role.oid = r.roleid
       where actor.rolname <> 'app_ledger' or target = 'public.app_releases'::regclass
    loop
      if entry.rolsuper or entry.rolbypassrls
        or entry.oid = (select relowner from pg_class where oid = target)
        or has_table_privilege(entry.oid, target, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
        or has_any_column_privilege(entry.oid, target, 'INSERT, UPDATE, REFERENCES')
        or (entry.actor <> 'app_ledger' and
          (has_table_privilege(entry.oid, target, 'SELECT')
            or has_any_column_privilege(entry.oid, target, 'SELECT'))) then
        raise exception 'item 272: residual authority on % for % via %', target, entry.actor, entry.rolname;
      end if;
    end loop;
  end loop;
end $$;
