-- Rollback for supabase/migrations/20261210130000_sched_event_kinds_refill.sql.
-- Run inside one transaction (begin; <this file>; commit;) — the lock needs it.
--
-- Deletes exactly the event kinds that migration recorded in doc_audit_log and
-- nothing else, then records each deletion there (op 'delete'). A second run
-- deletes nothing. A deleted kind's bookings and services keep their rows; their
-- kind_id becomes null (foreign key on delete set null). The ledger keeps the
-- version, so the migration does not run again.
lock table public.sched_event_kinds in share row exclusive mode;

with audited as (
  select org_id, ref_id from public.doc_audit_log
  where ref_type = 'sched_event_kind' and op = 'create'
    and changes @> '[{"field": "migration", "new": "20261210130000"}]'::jsonb
), removed as (
  delete from public.sched_event_kinds k
  using audited a
  where k.id = a.ref_id and k.org_id = a.org_id
  returning k.id, k.org_id
)
insert into public.doc_audit_log (org_id, ref_type, ref_id, actor_name, op, changes)
select r.org_id, 'sched_event_kind', r.id, 'Rollback of migration 20261210130000', 'delete',
  '[{"field": "migration", "old": "20261210130000", "new": null}]'::jsonb
from removed r;
