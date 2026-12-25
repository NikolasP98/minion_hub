-- Reception admissions are assigned explicitly to existing organization members.
-- Foreign-key removal revokes this clinic-specific access when membership ends.
create table public.clinic_reception_staff (
  org_id uuid not null,
  profile_id uuid not null,
  primary key (org_id,profile_id),
  foreign key (org_id,profile_id) references public.organization_members(organization_id,profile_id) on delete cascade
);
alter table public.clinic_reception_staff enable row level security;
alter table public.clinic_reception_staff force row level security;
revoke all on public.clinic_reception_staff from public, anon, authenticated, service_role, app_ledger;
grant select on public.clinic_reception_staff to app_ledger;
create policy clinic_reception_staff_self on public.clinic_reception_staff for select to app_ledger using (
  org_id::text=current_setting('app.current_org_id',true) and profile_id::text=current_setting('app.current_profile_id',true)
  and public.clinic_runtime_admitted(org_id)
);

create table public.clinic_arrivals (
  org_id uuid not null references public.organizations(id),
  id uuid not null,
  contact_id uuid not null references public.crm_contacts(id),
  clinic_day date not null,
  arrived_at timestamptz not null default now(),
  arrived_by uuid not null references public.profiles(id),
  status text not null default 'waiting' check (status in ('waiting','attended','withdrawn')),
  closed_at timestamptz,
  closed_by uuid references public.profiles(id),
  primary key (org_id,id),
  check ((status='waiting' and closed_at is null and closed_by is null) or
    (status<>'waiting' and closed_at is not null and closed_by is not null))
);
create unique index clinic_arrivals_waiting_contact on public.clinic_arrivals(org_id,clinic_day,contact_id) where status='waiting';
create index clinic_arrivals_day_idx on public.clinic_arrivals(org_id,clinic_day,arrived_at);
alter table public.clinic_arrivals enable row level security;
alter table public.clinic_arrivals force row level security;
revoke all on public.clinic_arrivals from public, anon, authenticated, service_role, app_ledger;
grant select, insert, update(status,closed_at,closed_by) on public.clinic_arrivals to app_ledger;
create policy clinic_arrivals_reception_read on public.clinic_arrivals for select to app_ledger using (
  org_id::text=current_setting('app.current_org_id',true) and exists(select 1 from public.clinic_reception_staff staff where staff.org_id=clinic_arrivals.org_id)
);
create policy clinic_arrivals_reception_insert on public.clinic_arrivals for insert to app_ledger with check (
  org_id::text=current_setting('app.current_org_id',true) and exists(select 1 from public.clinic_reception_staff staff where staff.org_id=clinic_arrivals.org_id)
  and exists(select 1 from public.crm_contacts c where c.id=clinic_arrivals.contact_id and c.org_id=clinic_arrivals.org_id::text and c.deleted_at is null)
  and status='waiting' and arrived_by::text=current_setting('app.current_profile_id',true)
);
create policy clinic_arrivals_reception_close on public.clinic_arrivals for update to app_ledger using (
  status='waiting' and exists(select 1 from public.clinic_reception_staff staff where staff.org_id=clinic_arrivals.org_id)
) with check (
  status in ('attended','withdrawn') and closed_by::text=current_setting('app.current_profile_id',true)
  and exists(select 1 from public.clinic_reception_staff staff where staff.org_id=clinic_arrivals.org_id)
);

-- Every successfully acknowledged idempotency key binds to the same arrival,
-- including when a second key acknowledges an already waiting patient.
create table public.clinic_arrival_requests (
  org_id uuid not null,
  request_id uuid not null,
  arrival_id uuid not null,
  actor uuid not null references public.profiles(id),
  contact_id uuid not null references public.crm_contacts(id),
  operation text not null check(operation='arrive'),
  primary key(org_id,request_id),
  foreign key(org_id,arrival_id) references public.clinic_arrivals(org_id,id)
);
alter table public.clinic_arrival_requests enable row level security;
alter table public.clinic_arrival_requests force row level security;
revoke all on public.clinic_arrival_requests from public,anon,authenticated,service_role,app_ledger;
grant select,insert on public.clinic_arrival_requests to app_ledger;
create policy clinic_arrival_requests_read on public.clinic_arrival_requests for select to app_ledger using (
  org_id::text=current_setting('app.current_org_id',true)
    and exists(select 1 from public.clinic_reception_staff s where s.org_id=clinic_arrival_requests.org_id)
);
create policy clinic_arrival_requests_insert on public.clinic_arrival_requests for insert to app_ledger with check (
  org_id::text=current_setting('app.current_org_id',true) and actor::text=current_setting('app.current_profile_id',true)
    and exists(select from public.clinic_arrivals a where a.org_id=clinic_arrival_requests.org_id
      and a.id=clinic_arrival_requests.arrival_id and a.contact_id=clinic_arrival_requests.contact_id)
);
