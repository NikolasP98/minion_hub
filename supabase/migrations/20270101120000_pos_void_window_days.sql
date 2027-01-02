-- How many calendar days back a sale can be voided from its own page.
-- Null = the organization never chose; the app then uses its default (7).
-- Additive and optional: the running version neither reads nor writes it.
alter table public.pos_settings
  add column if not exists void_window_days integer
    check (void_window_days between 0 and 365);
