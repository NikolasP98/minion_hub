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

-- app_ledger may only submit the fields that its case role can change. Copy
-- protected fields from the locked previous row inside the same statement.
create function public.clinic_workflow_check_commercial_scope() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare actor_role text; cash_authorized boolean;
begin
  if current_user <> 'app_ledger' or new.domain <> 'commercial' then return new; end if;
  select role,handle_cash and role in ('cashier','commercial') into strict actor_role,cash_authorized
    from public.clinic_workflow_staff where org_id=new.org_id;
  if tg_op='INSERT' then
    if new.body <> '{"offers":[],"lines":[],"payments":[],"movements":[],"followUps":[],"closedLines":[],"priceEvents":[]}'::jsonb
      or not exists(select from public.clinic_workflow_cases c
        where c.org_id=new.org_id and c.id=new.clinical_origin and c.domain='clinical' and c.contact_id=new.contact_id
          and public.clinic_workflow_case_body(c.id)  @> jsonb_build_object('consultation',jsonb_build_object('finalized',true,
            'profile',current_setting('app.current_profile_id',true))))
    then raise insufficient_privilege using message='Clinic commercial creation denied'; end if;
    return new;
  end if;
  if actor_role='doctor' then
    if (new.body - 'offers') <> '{}'::jsonb or not exists(
      select from public.clinic_workflow_cases c where c.org_id=new.org_id and c.id=new.clinical_origin
        and c.contact_id=new.contact_id and c.domain='clinical'
        and public.clinic_workflow_case_body(c.id) @> jsonb_build_object('consultation',jsonb_build_object(
          'finalized',true,'profile',current_setting('app.current_profile_id',true)))) then
      raise insufficient_privilege using message='Clinic recommendation fields required';
    end if;
    new.body=old.body || new.body;
    return new;
  end if;
  if not cash_authorized and new.body ?| array['payments','movements','closedLines'] then
    raise insufficient_privilege using message='Clinic cash capability required';
  end if;
  -- Sale and cashier updates can retain a doctor's decision, but cannot
  -- introduce or replace one. Match offers by stable line key.
  if new.body ? 'offers' and exists (
    select from jsonb_array_elements(new.body->'offers') proposed
    left join lateral (
      select prior from jsonb_array_elements(old.body->'offers') prior
      where prior->>'id'=proposed->>'id'
    ) original on true
    where (original.prior is null and (proposed->>'kind'<>'catalogue'
      or coalesce((proposed->>'evaluated')::boolean,false)
      or proposed ? 'evaluatedAt' or coalesce(jsonb_array_length(proposed->'evaluationEvents'),0)>0))
      or (original.prior is not null and (
        (proposed - 'status') is distinct from (original.prior - 'status')))
  ) or (new.body ? 'offers' and exists (
    select from jsonb_array_elements(old.body->'offers') prior
    where not exists(select from jsonb_array_elements(new.body->'offers') proposed
      where proposed->>'id'=prior->>'id')
  )) then
    raise insufficient_privilege using message='Clinic evaluation capability required';
  end if;
  if new.body ? 'priceEvents' then
    raise insufficient_privilege using message='Clinic price history is managed by the database';
  end if;
  new.body=old.body || new.body;
  if new.body->'lines' is distinct from old.body->'lines' then
    if actor_role in ('closer','commercial')
      and jsonb_array_length(old.body->'payments')=0 and jsonb_array_length(old.body->'closedLines')=0
      and (not cash_authorized or new.body->'closedLines'=old.body->'closedLines') then
      new.body=jsonb_set(new.body,'{priceEvents}',coalesce(old.body->'priceEvents','[]')
        || jsonb_build_array(jsonb_build_object('at',now(),'lines',new.body->'lines')));
    elsif not cash_authorized or exists(
      select value - 'active' from jsonb_array_elements(new.body->'lines')
      except all select value - 'active' from jsonb_array_elements(old.body->'lines')
    ) or jsonb_array_length(new.body->'lines') <> jsonb_array_length(old.body->'lines') then
      raise insufficient_privilege using message='Clinic pricing is locked';
    end if;
  end if;
  return new;
end
$$;
create trigger clinic_workflow_check_commercial_scope before insert or update on public.clinic_workflow_cases
  for each row execute function public.clinic_workflow_check_commercial_scope();
