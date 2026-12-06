-- Spec 139 §7: reminders test mode. While this list is non-empty, the reminders module messages only
-- these phones (digits only, matched on the last 9 digits). Null or empty = every booking, as before.
alter table public.sched_reminder_config
  add column if not exists test_phones text[];
