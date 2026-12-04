-- One-time fill: every organization without event kinds gets the four defaults
-- (same values as src/server/services/scheduling-default-kinds.ts). New
-- organizations get them at creation (bootstrapOrganization), so the calendar
-- GET no longer writes. Idempotent: an org that already has any kind is
-- skipped, and a row that already exists is left as it is.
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
on conflict do nothing;
