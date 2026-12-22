-- Isolated clinic workflow records. There are no POS, fiscal, stock, scheduling,
-- or messaging writers or triggers on these tables. All access is opt-in.
create table public.clinic_workflow_staff (
  org_id uuid not null,
  profile_id uuid not null,
  role text not null check (role in ('doctor','cosmetologist','obstetrician','digitizer','closer','commercial','cashier','clinic-admin','administrative-assistant')),
  initial_cosmetology boolean not null default false,
  print_documents boolean not null default false,
  reconcile_paper boolean not null default false,
  handle_cash boolean not null default false,
  cosmetology_products uuid[] not null default array[]::uuid[],
  primary key (org_id,profile_id),
  foreign key (org_id,profile_id) references public.organization_members(organization_id,profile_id) on delete cascade
);

create table public.clinic_workflow_prices (
  org_id uuid not null references public.organizations(id),
  product_id uuid not null references public.fin_products(id),
  starts_on date not null,
  ends_before date check (ends_before > starts_on),
  unit_cents integer not null check (unit_cents between 0 and 999999999),
  requires_evaluation boolean not null,
  performable boolean not null default false,
  primary key (org_id,product_id,starts_on)
);

create table public.clinic_workflow_options (
  org_id uuid not null references public.organizations(id),
  kind text not null check (kind in ('payment','discount')),
  key text not null,
  label text not null,
  max_discount_cents integer check(max_discount_cents between 0 and 999999999),
  max_discount_basis_points integer check(max_discount_basis_points between 0 and 10000),
  check ((kind='discount')=(max_discount_cents is not null and max_discount_basis_points is not null)),
  primary key (org_id,kind,key)
);

create table public.clinic_workflow_cases (
  org_id uuid not null references public.organizations(id),
  id uuid not null,
  domain text not null check(domain in ('clinical','historical','commercial')),
  contact_id uuid not null references public.crm_contacts(id),
  creator uuid not null references public.profiles(id),
  clinical_origin uuid,
  revision integer not null check(revision>=0),
  body jsonb not null check(jsonb_typeof(body)='object'),
  updated_at timestamptz not null default now(),
  primary key(org_id,id),
  foreign key(org_id,clinical_origin) references public.clinic_workflow_cases(org_id,id),
  check ((domain='commercial')=(clinical_origin is not null))
);
create index clinic_workflow_case_contact on public.clinic_workflow_cases(org_id,contact_id,domain);

create table public.clinic_workflow_case_access (
  org_id uuid not null,
  case_id uuid not null,
  profile_id uuid not null,
  primary key(org_id,case_id,profile_id),
  foreign key(org_id,case_id) references public.clinic_workflow_cases(org_id,id) on delete cascade,
  foreign key(org_id,profile_id) references public.clinic_workflow_staff(org_id,profile_id) on delete cascade
);

create table public.clinic_workflow_revisions (
  org_id uuid not null,
  case_id uuid not null,
  revision integer not null,
  request_id uuid not null,
  actor uuid not null references public.profiles(id),
  event text not null,
  fingerprint text not null,
  body jsonb not null,
  recorded_at timestamptz not null default now(),
  primary key(org_id,case_id,revision),
  unique(org_id,case_id,request_id),
  foreign key(org_id,case_id) references public.clinic_workflow_cases(org_id,id) on delete cascade
);

do $$ declare n text; begin
  foreach n in array array['clinic_workflow_staff','clinic_workflow_prices','clinic_workflow_options',
    'clinic_workflow_cases','clinic_workflow_case_access','clinic_workflow_revisions'] loop
    execute format('alter table public.%I enable row level security',n);
    execute format('alter table public.%I force row level security',n);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role, app_ledger',n);
    execute format('grant select on public.%I to app_ledger',n);
    execute format($policy$create policy clinic_workflow_org_fence on public.%I
      as restrictive for all to app_ledger
      using (org_id::text=current_setting('app.current_org_id',true))
      with check (org_id::text=current_setting('app.current_org_id',true))$policy$,n);
  end loop;
end $$;

-- Only the role-shaped RPC may return a case body. Even a commercial case
-- creator cannot read raw JSON, including with RETURNING on a write.
revoke select on public.clinic_workflow_cases from app_ledger;
grant select(org_id,id,domain,contact_id,creator,clinical_origin,revision,updated_at)
  on public.clinic_workflow_cases to app_ledger;

grant insert(org_id,id,domain,contact_id,creator,clinical_origin,revision,body),
  update(revision,body,updated_at) on public.clinic_workflow_cases to app_ledger;
revoke select on public.clinic_workflow_revisions from app_ledger;
grant select(org_id,case_id,revision,request_id,actor,fingerprint), insert on public.clinic_workflow_revisions to app_ledger;

create policy clinic_workflow_staff_self on public.clinic_workflow_staff for select to app_ledger using (
  org_id::text=current_setting('app.current_org_id',true) and profile_id::text=current_setting('app.current_profile_id',true)
  and public.clinic_runtime_admitted(org_id)
);
create policy clinic_workflow_prices_member on public.clinic_workflow_prices for select to app_ledger using (
  exists(select 1 from public.clinic_workflow_staff s where s.org_id=clinic_workflow_prices.org_id
    and s.role in ('closer','commercial','cashier'))
);
create policy clinic_workflow_options_member on public.clinic_workflow_options for select to app_ledger using (
  exists(select 1 from public.clinic_workflow_staff s where s.org_id=clinic_workflow_options.org_id
    and ((kind='discount' and s.role in ('closer','commercial'))
      or (kind='payment' and s.role in ('cashier','commercial') and s.handle_cash)))
);
create policy clinic_workflow_case_access_self on public.clinic_workflow_case_access for select to app_ledger using (
  org_id::text=current_setting('app.current_org_id',true) and profile_id::text=current_setting('app.current_profile_id',true)
);

-- Both the domain role and explicit case authority are checked on the database
-- boundary. A billing assignment does not let that role read a clinical case.
create policy clinic_workflow_case_member on public.clinic_workflow_cases for select to app_ledger using (
  (creator::text=current_setting('app.current_profile_id',true) or exists(
    select 1 from public.clinic_workflow_case_access a where a.org_id=clinic_workflow_cases.org_id and a.case_id=clinic_workflow_cases.id))
  and exists(select 1 from public.clinic_workflow_staff s where s.org_id=clinic_workflow_cases.org_id and (
    (domain='clinical' and s.role in ('doctor','cosmetologist','obstetrician')) or
    (domain='historical' and s.role in ('doctor','digitizer')) or
    (domain='commercial' and (s.role in ('doctor','closer','commercial') or (s.role='cashier' and s.handle_cash)))
  ))
);
create policy clinic_workflow_case_create on public.clinic_workflow_cases for insert to app_ledger with check (
  creator::text=current_setting('app.current_profile_id',true) and revision=0 and exists(
    select 1 from public.crm_contacts c where c.org_id=clinic_workflow_cases.org_id::text and c.id=clinic_workflow_cases.contact_id and c.deleted_at is null)
  and exists(select 1 from public.clinic_workflow_staff s where s.org_id=clinic_workflow_cases.org_id and (
    (domain='clinical' and (s.role='doctor' or (s.role='cosmetologist' and s.initial_cosmetology))) or
    (domain='historical' and s.role='digitizer') or
    (domain='commercial' and s.role='doctor')
  ))
);
-- Reuse the explicit read grant on commands even when SQL does not return rows.
create policy clinic_workflow_case_revision on public.clinic_workflow_cases for update to app_ledger using (
  (creator::text=current_setting('app.current_profile_id',true) or exists(
    select 1 from public.clinic_workflow_case_access a where a.org_id=clinic_workflow_cases.org_id and a.case_id=clinic_workflow_cases.id))
  and exists(select 1 from public.clinic_workflow_staff s where s.org_id=clinic_workflow_cases.org_id and (
    (domain='clinical' and s.role in ('doctor','cosmetologist','obstetrician')) or
    (domain='historical' and s.role in ('doctor','digitizer')) or
    (domain='commercial' and (s.role in ('doctor','closer','commercial') or (s.role='cashier' and s.handle_cash)))
  ))
) with check (
  (creator::text=current_setting('app.current_profile_id',true) or exists(
    select 1 from public.clinic_workflow_case_access a where a.org_id=clinic_workflow_cases.org_id and a.case_id=clinic_workflow_cases.id))
  and exists(select 1 from public.clinic_workflow_staff s where s.org_id=clinic_workflow_cases.org_id and (
    (domain='clinical' and s.role in ('doctor','cosmetologist','obstetrician')) or
    (domain='historical' and s.role in ('doctor','digitizer')) or
    (domain='commercial' and (s.role in ('doctor','closer','commercial') or (s.role='cashier' and s.handle_cash)))
  ))
);

create policy clinic_workflow_revision_read on public.clinic_workflow_revisions for select to app_ledger using (
  exists(select 1 from public.clinic_workflow_cases c where c.org_id=clinic_workflow_revisions.org_id and c.id=clinic_workflow_revisions.case_id)
);
create policy clinic_workflow_revision_insert on public.clinic_workflow_revisions for insert to app_ledger with check (
  actor::text=current_setting('app.current_profile_id',true) and exists(
    select 1 from public.clinic_workflow_cases c where c.org_id=clinic_workflow_revisions.org_id and c.id=clinic_workflow_revisions.case_id and c.revision=clinic_workflow_revisions.revision)
);

create function public.clinic_workflow_case_body(case_key uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  select case
    when c.domain <> 'commercial' then c.body
    when s.role in ('cashier','commercial') and s.handle_cash then c.body - 'priceEvents'
    when s.role='doctor' then jsonb_build_object('offers',c.body->'offers')
    else (c.body - array['payments','movements','closedLines','priceEvents'])
      || jsonb_build_object('pricingLocked', jsonb_array_length(c.body->'payments')>0
        or jsonb_array_length(c.body->'closedLines')>0)
  end
  from public.clinic_workflow_cases c
  join public.clinic_workflow_staff s on s.org_id=c.org_id
    and s.profile_id::text=current_setting('app.current_profile_id',true)
  join public.crm_contacts contact on contact.org_id=c.org_id::text and contact.id=c.contact_id
  where c.id=case_key and c.org_id::text=current_setting('app.current_org_id',true)
    and contact.deleted_at is null and public.clinic_runtime_admitted(c.org_id)
    and (c.creator=s.profile_id or exists(select from public.clinic_workflow_case_access a
      where a.org_id=c.org_id and a.case_id=c.id and a.profile_id=s.profile_id))
    and ((c.domain='clinical' and s.role in ('doctor','cosmetologist','obstetrician'))
      or (c.domain='historical' and s.role in ('doctor','digitizer'))
      or (c.domain='commercial' and (s.role in ('doctor','closer','commercial')
        or (s.role='cashier' and s.handle_cash))))
$$;
revoke all on function public.clinic_workflow_case_body(uuid) from public,anon,authenticated,service_role;
grant execute on function public.clinic_workflow_case_body(uuid) to app_ledger;

create function public.clinic_workflow_clinical_catalogue()
returns table(product uuid,label text)
language sql stable security definer set search_path=pg_catalog,public as $$
  select distinct f.id,f.name from public.fin_products f
  join public.clinic_workflow_prices p on p.product_id=f.id and p.org_id::text=f.org_id
  join public.clinic_workflow_staff s on s.org_id=p.org_id and s.role='doctor'
    and s.profile_id::text=current_setting('app.current_profile_id',true)
  where f.org_id=current_setting('app.current_org_id',true) and public.clinic_runtime_admitted(p.org_id)
    and f.active and p.starts_on<=(now() at time zone 'America/Lima')::date
    and (p.ends_before is null or p.ends_before>(now() at time zone 'America/Lima')::date)
  order by f.name,f.id
$$;
revoke all on function public.clinic_workflow_clinical_catalogue() from public,anon,authenticated,service_role;
grant execute on function public.clinic_workflow_clinical_catalogue() to app_ledger;

create function public.clinic_workflow_clinical_scope(visit uuid)
returns table(org_id uuid, id uuid, contact_id uuid)
language sql stable set search_path=pg_catalog,public as $$
  select c.org_id, c.id, c.contact_id from public.clinic_workflow_cases c
  join public.clinic_workflow_staff s on s.org_id=c.org_id
    and s.profile_id::text=current_setting('app.current_profile_id',true)
    and s.role in ('doctor','cosmetologist','obstetrician')
  where c.org_id::text=current_setting('app.current_org_id',true) and c.id=visit and c.domain='clinical'
    and public.clinic_runtime_admitted(c.org_id)
    and (c.creator=s.profile_id or exists(select 1 from public.clinic_workflow_case_access a
      where a.org_id=c.org_id and a.case_id=c.id and a.profile_id=s.profile_id))
$$;
revoke all on function public.clinic_workflow_clinical_scope(uuid) from public,anon,authenticated,service_role,app_ledger;

create function public.clinic_workflow_purchase_choices(visit uuid)
returns table(sale_id uuid, line_id text, label text)
language sql stable security definer set search_path=pg_catalog,public as $$
  select distinct sale.id, item->>'id', item->>'label' from public.clinic_workflow_clinical_scope(visit) c
  join public.clinic_workflow_cases sale on sale.org_id=c.org_id
    and sale.domain='commercial' and sale.clinical_origin=c.id and sale.contact_id=c.contact_id
  cross join lateral (
    select value item from jsonb_array_elements(sale.body->'lines')
    union
    select line from jsonb_array_elements(sale.body->'priceEvents') event
      cross join lateral jsonb_array_elements(event->'lines') line
  ) chosen
  where item->>'performable'='true'
  order by sale.id, item->>'id', item->>'label'
  limit 100
$$;
revoke all on function public.clinic_workflow_purchase_choices(uuid) from public,anon,authenticated,service_role,app_ledger;
grant execute on function public.clinic_workflow_purchase_choices(uuid) to app_ledger;

-- Give an authorized clinical actor only the source-line eligibility proof.
-- Medical staff do not need the payer, amounts, or journal of the sale.
create function public.clinic_workflow_purchase_proof(visit uuid, sale uuid, line_key text, performed_at timestamptz)
returns table(product text, quantity integer, fully_paid boolean, needs_evaluation boolean, approved boolean)
language sql volatile security definer set search_path=pg_catalog,public as $$
  with chosen as (
    select commercial.body from public.clinic_workflow_clinical_scope(visit) c
    join public.clinic_workflow_cases commercial on commercial.org_id=c.org_id and commercial.id=sale
      and commercial.domain='commercial' and commercial.clinical_origin=c.id and commercial.contact_id=c.contact_id
    for share of commercial
  )
  select item->>'product',
    case when eligible.ok then (item->>'qty')::int else 0 end,
    eligible.ok, (item->>'requiresEvaluation')::boolean,
    coalesce(evaluation.approved,false)
  from chosen
  left join lateral (
    select event->'lines' lines from jsonb_array_elements(chosen.body->'priceEvents')
      with ordinality as history(event,position)
    where (event->>'at')::timestamptz<=performed_at
    order by (event->>'at')::timestamptz desc, position desc limit 1
  ) history on true
  cross join lateral jsonb_array_elements(coalesce(history.lines,
    case when coalesce(jsonb_array_length(chosen.body->'priceEvents'),0)=0 then chosen.body->'lines' end
  )) item
  cross join lateral (
    select (item->>'qty')::numeric * (item->>'quoted')::numeric - (item->>'discount')::numeric original
  ) price
  cross join lateral (
    select coalesce(sum((part->>'amount')::numeric),0) collected,
      coalesce(sum(adjustments.refunded),0) refunded, coalesce(sum(adjustments.reversed),0) reversed
    from jsonb_array_elements(chosen.body->'payments') p
    cross join lateral jsonb_array_elements(p->'allocations') part
    cross join lateral (
      select sum((a->>'amount')::numeric) filter(where m->>'mode'='refund') refunded,
        sum((a->>'amount')::numeric) filter(where m->>'mode'='reverse') reversed
      from jsonb_array_elements(chosen.body->'movements') m,
           jsonb_array_elements(m->'allocations') a
      where a->>'allocation'=part->>'id' and (m->>'at')::timestamptz<=performed_at
    ) adjustments
    where part->>'line'=line_key and (p->>'at')::timestamptz<=performed_at
  ) amounts
  cross join lateral (
    select (price.original - amounts.refunded > 0 and
            amounts.collected - amounts.refunded - amounts.reversed = price.original - amounts.refunded)
           or (price.original=0 and item->>'approvedFree'='true') ok
  ) eligible
  left join lateral (
    select (event->>'approved')::boolean approved from jsonb_array_elements(chosen.body->'offers') offer
    cross join lateral jsonb_array_elements(
      case when jsonb_array_length(coalesce(offer->'evaluationEvents','[]'))=0 and offer ? 'evaluatedAt'
           then jsonb_build_array(jsonb_build_object('at',offer->>'evaluatedAt','approved',offer->>'evaluated'))
           else coalesce(offer->'evaluationEvents','[]') end
    ) with ordinality decisions(event,position)
    where offer->>'id'=line_key and (event->>'at')::timestamptz<=performed_at
    order by (event->>'at')::timestamptz desc,position desc limit 1
  ) evaluation on true
  where item->>'id'=line_key and item->>'performable'='true'
    and (item->>'pricedAt')::timestamptz<=performed_at
    and not exists(select from jsonb_array_elements(chosen.body->'closedLines') closed
      where closed->>'id'=line_key and (closed->>'at')::timestamptz<=performed_at)
$$;
revoke all on function public.clinic_workflow_purchase_proof(uuid,uuid,text,timestamptz) from public,anon,authenticated,service_role,app_ledger;
grant execute on function public.clinic_workflow_purchase_proof(uuid,uuid,text,timestamptz) to app_ledger;
