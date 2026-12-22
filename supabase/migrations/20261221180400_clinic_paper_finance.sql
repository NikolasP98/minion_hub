-- Reconciliation has its own append-only, revision-bound records. Finance can
-- read the documentary totals but never obtains SELECT or UPDATE on the note.
create table clinic_cutover.paper_reconciliations (
  org_id uuid not null,
  case_id uuid not null,
  paper_revision integer not null,
  request_id uuid not null,
  actor uuid not null references public.profiles(id),
  reason text not null check(length(btrim(reason)) between 1 and 4000),
  recorded_at timestamptz not null default now(),
  primary key(org_id,case_id,paper_revision),
  unique(org_id,case_id,request_id),
  foreign key(org_id,case_id,paper_revision)
    references public.clinic_workflow_revisions(org_id,case_id,revision)
);
alter table clinic_cutover.paper_reconciliations enable row level security;
alter table clinic_cutover.paper_reconciliations force row level security;
revoke all on clinic_cutover.paper_reconciliations from public,anon,authenticated,service_role,app_ledger;

create function clinic_cutover.finance_paper_scope(target uuid, owner_scope uuid)
returns table(org_id uuid,id uuid,contact_id uuid,revision integer)
language sql stable set search_path=pg_catalog,public as $$
  select w.org_id,w.id,w.contact_id,w.revision
  from public.clinic_workflow_cases w
  join public.clinic_workflow_staff s on s.org_id=w.org_id and s.reconcile_paper
    and s.role in ('commercial','cashier') and s.profile_id::text=current_setting('app.current_profile_id',true)
  join public.clinic_workflow_case_access a on a.org_id=w.org_id and a.case_id=w.id and a.profile_id=s.profile_id
  join public.crm_contacts c on c.id=w.contact_id and c.org_id=w.org_id::text and c.deleted_at is null
    and (owner_scope is null or c.owner_id=owner_scope)
  where (target is null or w.id=target) and w.domain='historical'
    and w.body->'record'->>'submit'='true' and public.clinic_runtime_admitted(w.org_id)
$$;
revoke all on function clinic_cutover.finance_paper_scope(uuid,uuid) from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_paper_finance_cases(target uuid, owner_scope uuid)
returns table(id uuid,contact_id uuid,name text,revision integer,record jsonb,reconciliation text)
language sql stable security definer set search_path=pg_catalog,public as $$
  select f.id,f.contact_id,c.display_name,f.revision,
    jsonb_build_object('reference',w.body->'record'->'reference','occurredOn',w.body->'record'->'occurredOn',
      'occurredAt',w.body->'record'->'occurredAt','stated',w.body->'record'->'stated','computed',w.body->'record'->'computed',
      'summary','','submit',true,'computedEvidence',coalesce(w.body->'record'->'computedEvidence','false'::jsonb)),
    coalesce(r.reason,'')
  from clinic_cutover.finance_paper_scope(target,owner_scope) f
  join public.clinic_workflow_cases w on w.org_id=f.org_id and w.id=f.id
  join public.crm_contacts c on c.org_id=f.org_id::text and c.id=f.contact_id
  left join clinic_cutover.paper_reconciliations r on r.org_id=f.org_id and r.case_id=f.id and r.paper_revision=f.revision
  order by w.updated_at desc,w.id limit 100
$$;
revoke all on function public.clinic_paper_finance_cases(uuid,uuid) from public,anon,authenticated,service_role,app_ledger;
grant execute on function public.clinic_paper_finance_cases(uuid,uuid) to app_ledger;

create function public.clinic_reconcile_paper(target uuid, owner_scope uuid, expected_revision integer, request_key uuid, note text)
returns text language plpgsql volatile security definer set search_path=pg_catalog,public as $$
declare
  selected record;
  prior clinic_cutover.paper_reconciliations%rowtype;
  actor_id uuid := nullif(current_setting('app.current_profile_id',true),'')::uuid;
begin
  if note is null or length(btrim(note)) not between 1 and 4000 then return 'invalid'; end if;
  select w.org_id,w.id,w.revision,w.body->'record'->>'computedEvidence' evidence into selected from clinic_cutover.finance_paper_scope(target,owner_scope) f
    join public.clinic_workflow_cases w on w.org_id=f.org_id and w.id=f.id for update of w;
  if not found then return 'denied'; end if;
  select * into prior from clinic_cutover.paper_reconciliations r
    where r.org_id=selected.org_id and r.case_id=selected.id and r.request_id=request_key;
  if found then
    if prior.actor=actor_id and prior.reason=note and prior.paper_revision=expected_revision then return 'replayed'; end if;
    return 'request-conflict';
  end if;
  if selected.revision<>expected_revision then return 'stale-revision'; end if;
  if selected.evidence is distinct from 'true' then return 'historical-documentary-evidence'; end if;
  insert into clinic_cutover.paper_reconciliations(org_id,case_id,paper_revision,request_id,actor,reason)
    values(selected.org_id,selected.id,selected.revision,request_key,actor_id,note) on conflict do nothing;
  if found then return 'saved'; end if;
  return 'historical-reconciliation';
end
$$;
revoke all on function public.clinic_reconcile_paper(uuid,uuid,integer,uuid,text) from public,anon,authenticated,service_role,app_ledger;
grant execute on function public.clinic_reconcile_paper(uuid,uuid,integer,uuid,text) to app_ledger;

create function public.clinic_workflow_check_money_scope() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
  if current_user='app_ledger' and new.domain='commercial' and (
    new.body->'payments' is distinct from old.body->'payments' or
    new.body->'movements' is distinct from old.body->'movements' or
    new.body->'closedLines' is distinct from old.body->'closedLines'
  ) and not exists(select from public.clinic_workflow_staff s where s.org_id=new.org_id and s.handle_cash
    and s.profile_id::text=current_setting('app.current_profile_id',true) and s.role in ('cashier','commercial'))
  then raise insufficient_privilege using message='Clinic cash capability required'; end if;
  return new;
end
$$;
create trigger clinic_workflow_check_money_scope before update on public.clinic_workflow_cases
  for each row execute function public.clinic_workflow_check_money_scope();
