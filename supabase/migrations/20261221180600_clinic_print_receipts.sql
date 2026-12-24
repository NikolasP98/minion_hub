-- Record an authenticated print request. Browser and physical printer
-- completion are outside this receipt's scope.
create table public.clinic_print_requests (
  org_id uuid not null,
  case_id uuid not null,
  request_id uuid not null,
  actor uuid not null references public.profiles(id),
  revision integer not null check(revision>=0),
  variant text not null check(variant in ('case','payment','movement')),
  entry_number integer not null check(entry_number>=0),
  recorded_at timestamptz not null default now(),
  primary key(org_id,actor,request_id),
  foreign key(org_id,case_id) references public.clinic_workflow_cases(org_id,id)
);
alter table public.clinic_print_requests enable row level security;
alter table public.clinic_print_requests force row level security;
revoke all on public.clinic_print_requests from public,anon,authenticated,service_role,app_ledger;
grant insert,select on public.clinic_print_requests to app_ledger;
create policy clinic_print_read on public.clinic_print_requests for select to app_ledger using (
  org_id::text=current_setting('app.current_org_id',true)
    and actor::text=current_setting('app.current_profile_id',true)
    and exists(select from public.clinic_workflow_staff s where s.org_id=clinic_print_requests.org_id
      and s.print_documents and (s.role in ('cashier','commercial') and s.handle_cash
        or (variant='case' and not exists(select from public.clinic_workflow_cases c
          where c.org_id=clinic_print_requests.org_id and c.id=case_id and c.domain='commercial'))))
);
create policy clinic_print_insert on public.clinic_print_requests for insert to app_ledger with check (
  org_id::text=current_setting('app.current_org_id',true)
    and actor::text=current_setting('app.current_profile_id',true)
    and exists(select from public.clinic_workflow_staff s where s.org_id=clinic_print_requests.org_id
      and s.print_documents and (s.role in ('cashier','commercial') and s.handle_cash
        or (variant='case' and not exists(select from public.clinic_workflow_cases c
          where c.org_id=clinic_print_requests.org_id and c.id=case_id and c.domain='commercial'))))
    and (exists(select from public.clinic_workflow_cases c where c.org_id=clinic_print_requests.org_id
        and c.id=clinic_print_requests.case_id and c.revision=clinic_print_requests.revision)
      or exists(select from public.clinic_paper_finance_cases(clinic_print_requests.case_id,null) paper
        where paper.revision=clinic_print_requests.revision))
);
