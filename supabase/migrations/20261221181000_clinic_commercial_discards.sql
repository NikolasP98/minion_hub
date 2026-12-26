-- A verified discard is terminal for this actor's request on this case.
-- Keep the receipt after role changes and never reserve another actor's key.
create table public.clinic_commercial_discards (
  org_id uuid not null,
  case_id uuid not null,
  actor uuid not null,
  request_id uuid not null,
  discarded_at timestamptz not null default now(),
  primary key (org_id,case_id,actor,request_id),
  foreign key (org_id,case_id) references public.clinic_workflow_cases(org_id,id) on delete cascade
);
alter table public.clinic_commercial_discards enable row level security;
alter table public.clinic_commercial_discards force row level security;
revoke all on public.clinic_commercial_discards from public,anon,authenticated,service_role,app_ledger;
grant select on public.clinic_commercial_discards to app_ledger;
grant insert(org_id,case_id,actor,request_id) on public.clinic_commercial_discards to app_ledger;

create policy clinic_commercial_discard_read on public.clinic_commercial_discards for select to app_ledger using (
  org_id::text=current_setting('app.current_org_id',true)
    and actor::text=current_setting('app.current_profile_id',true)
    and exists(select from public.clinic_workflow_cases c
      where c.org_id=clinic_commercial_discards.org_id and c.id=case_id and c.domain='commercial')
);
create policy clinic_commercial_discard_insert on public.clinic_commercial_discards for insert to app_ledger with check (
  org_id::text=current_setting('app.current_org_id',true)
    and actor::text=current_setting('app.current_profile_id',true)
    and exists(select from public.clinic_workflow_cases c
      where c.org_id=clinic_commercial_discards.org_id and c.id=case_id and c.domain='commercial')
);

-- Serialize a direct receipt insert with the same case row used by save.
-- This also prevents a trusted app writer from recording both outcomes.
create function public.clinic_check_commercial_receipt() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
  perform id from public.clinic_workflow_cases where org_id=new.org_id and id=new.case_id for update;
  if tg_table_name='clinic_commercial_discards' then
    if exists(select from public.clinic_workflow_revisions r where r.org_id=new.org_id
      and r.case_id=new.case_id and r.request_id=new.request_id and r.actor=new.actor) then
      raise exception using errcode='23514', message='Request already committed';
    end if;
  elsif exists(select from public.clinic_commercial_discards d where d.org_id=new.org_id
      and d.case_id=new.case_id and d.request_id=new.request_id and d.actor=new.actor) then
    raise exception using errcode='23514', message='Request already discarded';
  end if;
  return new;
end $$;
revoke all on function public.clinic_check_commercial_receipt() from public,anon,authenticated,service_role,app_ledger;
create trigger clinic_check_discarded_receipt before insert on public.clinic_workflow_revisions
  for each row execute function public.clinic_check_commercial_receipt();
create trigger clinic_check_committed_receipt before insert on public.clinic_commercial_discards
  for each row execute function public.clinic_check_commercial_receipt();
