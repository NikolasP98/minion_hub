-- Unique-version replay of 20261204120000_sched_event_kinds_default_fill.sql.
-- That file shares its version with 20261204120000_whatsapp_number_claims.sql
-- and the ledger records one file per version, so on a database where the
-- claims file took the version this fill never ran.
--
-- Every organization that has no event kind when this runs gets the four
-- defaults (same values as src/server/services/scheduling-default-kinds.ts).
-- An organization with any kind is not touched, and a second run inserts
-- nothing. Each inserted kind gets one doc_audit_log row (ref_type
-- 'sched_event_kind', op 'create', the migration version in changes); the
-- rollback, supabase/scripts/2026-12-10-sched-event-kinds-refill-rollback.sql,
-- deletes exactly those kinds.

-- Hold off concurrent kind writes so "has no kind" stays true until commit.
lock table public.sched_event_kinds in share row exclusive mode;

with inserted as (
  insert into public.sched_event_kinds (org_id, name, color, position, is_default)
  select o.id::text, k.name, k.color, k.position, k.is_default
  from public.organizations o
  cross join (values
    ('Appointment', '#3b82f6', 0, true),
    ('Block',       '#6b7280', 1, false),
    ('Meeting',     '#a855f7', 2, false),
    ('Internal',    '#f59e0b', 3, false)
  ) as k(name, color, position, is_default)
  where not exists (
    select 1 from public.sched_event_kinds e where e.org_id = o.id::text
  )
  on conflict do nothing
  returning id, org_id, name, is_default
)
insert into public.doc_audit_log (org_id, ref_type, ref_id, actor_name, op, changes)
select i.org_id, 'sched_event_kind', i.id, 'Migration 20261210130000', 'create',
  jsonb_build_array(
    jsonb_build_object('field', 'name', 'old', null, 'new', i.name),
    jsonb_build_object('field', 'is_default', 'old', null, 'new', i.is_default),
    jsonb_build_object('field', 'migration', 'old', null, 'new', '20261210130000')
  )
from inserted i;
