-- Spec 148 slice 2: an automatic close (hourly job, or the first sale after local
-- midnight) records counted = expected. When the shift took cash, nobody actually
-- counted it — this flag asks the next POS manager "¿Cuánto efectivo había al
-- cierre?" until someone records the real count.
alter table public.pos_shifts
  add column if not exists cash_count_due boolean not null default false;
