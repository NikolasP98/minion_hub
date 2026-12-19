-- Meta spec 207 slice 1: per-org change history starts with the agenda. Expand-only.
--
-- doc_audit_log gains the columns a row-level history needs: the table, the row images and the
-- transaction that made the change (a change = one transaction in one org, the unit of a later
-- undo). One trigger function captures every insert, update and delete on a covered table; this
-- migration attaches it to sched_bookings and sched_booking_products only.
--
-- * ref_type = the table name ('sched_bookings'), which no existing reader filters on
--   (listEntityTimeline reads 'sched_booking', 'crm_contact', ...), so they see no new rows.
-- * An update whose tracked columns did not change writes nothing (the no-op skip): a nightly
--   job or a re-save never fills the history.
-- * updated_at / synced_at are bookkeeping: never diffed, never stored.
-- * org_id comes from the changed row, not the session, so a script or job write (no org
--   session) is still recorded in the right org, and a history row can never land in another.
-- * SECURITY DEFINER: the app role (app_ledger) keeps only insert+select on doc_audit_log; the
--   function writes as its owner, which bypasses the forced row security on the audit table.
-- * Rows with source = 'row' are deleted only by the retention tick after the plan's window
--   (src/server/services/change-history-retention.ts). App rows (source = 'app') are kept.
--
-- TODO(handoff): covered tables without a uuid id (spec coverage.md, 24 of them) need row_key
-- and a nullable ref_id, and the covered-list test (FR-011) must land before more tables are
-- covered; both come with spec 207 slice 5. Meta proposals/2026-12-17-org-change-history-open-ends.md.
-- Undo: drop the two triggers and the function; the new columns are nullable and unused by old code.
alter table public.doc_audit_log
  add column if not exists table_name text,
  add column if not exists "before" jsonb,
  add column if not exists "after" jsonb,
  add column if not exists txid bigint,
  add column if not exists source text default 'app';
--> statement-breakpoint

-- Retention scans only trigger rows by age; app rows (99% of today's table) stay out of it.
create index if not exists doc_audit_log_row_retention_idx
  on public.doc_audit_log (occurred_at) where source = 'row';
--> statement-breakpoint

create or replace function public.org_change_history_capture()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  bookkeeping constant text[] := array['updated_at', 'synced_at'];
  old_row jsonb;
  new_row jsonb;
  diff jsonb := '[]'::jsonb;
  changed jsonb;
  actor text := current_setting('app.current_profile_id', true);
begin
  if tg_op <> 'INSERT' then old_row := to_jsonb(old) - bookkeeping; end if;
  if tg_op <> 'DELETE' then new_row := to_jsonb(new) - bookkeeping; end if;
  if tg_op = 'UPDATE' then
    if old_row = new_row then return null; end if;
    select coalesce(jsonb_agg(jsonb_build_object(
             'field', k, 'label', null, 'old', old_row -> k, 'new', new_row -> k) order by k), '[]')
      into diff
      from (select jsonb_object_keys(old_row) as k
            union select jsonb_object_keys(new_row)) keys
     where old_row -> k is distinct from new_row -> k;
  end if;
  changed := coalesce(new_row, old_row);
  insert into public.doc_audit_log
    (org_id, ref_type, ref_id, actor_id, op, changes, table_name, "before", "after", txid, source)
  values (
    changed ->> 'org_id', tg_table_name, (changed ->> 'id')::uuid,
    -- A malformed setting must never fail the business write: record "system" instead.
    case when actor ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         then actor::uuid end,
    case tg_op when 'INSERT' then 'create' when 'UPDATE' then 'update' else 'delete' end,
    diff, tg_table_name, old_row, new_row, txid_current(), 'row');
  return null;
end;
$$;
--> statement-breakpoint
revoke all on function public.org_change_history_capture() from public;
--> statement-breakpoint
-- Supabase's default privileges grant new functions to the API roles; a trigger needs none.
do $$ declare api_role text; begin
  foreach api_role in array array['anon', 'authenticated', 'service_role', 'app_ledger'] loop
    if exists (select 1 from pg_roles where rolname = api_role) then
      execute format('revoke all on function public.org_change_history_capture() from %I', api_role);
    end if;
  end loop;
end $$;
--> statement-breakpoint
-- The trigger writes rows of any org with no org session (jobs, scripts). That only passes
-- doc_audit_log's row level security when the function owner bypasses it; fail here instead
-- of failing every such booking write later.
do $$ declare fn_owner name; can_bypass boolean; table_owner name; rls boolean; forced boolean;
begin
  select r.rolname, r.rolsuper or r.rolbypassrls into fn_owner, can_bypass
    from pg_catalog.pg_proc p join pg_catalog.pg_roles r on r.oid = p.proowner
   where p.oid = 'public.org_change_history_capture()'::regprocedure;
  select pg_catalog.pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity
    into table_owner, rls, forced
    from pg_catalog.pg_class c where c.oid = 'public.doc_audit_log'::regclass;
  if rls and not can_bypass and (forced or fn_owner <> table_owner) then
    raise exception 'org change history: function owner % cannot bypass row level security on doc_audit_log', fn_owner;
  end if;
end $$;
--> statement-breakpoint

drop trigger if exists org_change_history on public.sched_bookings;
--> statement-breakpoint
create trigger org_change_history after insert or update or delete on public.sched_bookings
  for each row execute function public.org_change_history_capture();
--> statement-breakpoint
drop trigger if exists org_change_history on public.sched_booking_products;
--> statement-breakpoint
create trigger org_change_history after insert or update or delete on public.sched_booking_products
  for each row execute function public.org_change_history_capture();
