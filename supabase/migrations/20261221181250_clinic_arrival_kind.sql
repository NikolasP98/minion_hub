-- Old queue rows have no reliable type. Leave them unset until a receptionist
-- enters a new typed arrival. Only a live consultation can open a case here.
alter table public.clinic_arrivals add column visit_kind text check (visit_kind in ('consultation','control'));

-- Source reception can withdraw a typed arrival. A clinical save is the
-- authority for attending it. Preserve the legacy untyped manual path.
create policy clinic_arrivals_typed_clinical_close on public.clinic_arrivals
  as restrictive for update to app_ledger with check (visit_kind is null or status='withdrawn');
