-- Restricted immutable archive. The ingest role owns writes and can roll back a
-- complete snapshot by its tenant and id. Application roles have no payload access.
create schema clinic_cutover;
revoke all on schema clinic_cutover from public, anon, authenticated, service_role, app_ledger;

create table clinic_cutover.snapshots (
  org_id uuid not null references public.organizations(id),
  id uuid not null,
  source_cutoff timestamptz not null,
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  imported_at timestamptz not null default now(),
  primary key (org_id, id),
  unique (org_id, source_cutoff),
  unique (org_id, digest)
);

create table clinic_cutover.records (
  org_id uuid not null,
  snapshot_id uuid not null,
  source_table text not null check (source_table not in ('public.sesion_acceso')),
  source_key text not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  primary key (org_id, snapshot_id, source_table, source_key),
  foreign key (org_id, snapshot_id) references clinic_cutover.snapshots(org_id,id) on delete cascade,
  check (source_table <> 'public.cuenta_acceso' or payload - array['id_usuario','habilitado','version_acceso','actualizado_en'] = '{}'::jsonb)
);

alter table clinic_cutover.snapshots enable row level security;
alter table clinic_cutover.snapshots force row level security;
alter table clinic_cutover.records enable row level security;
alter table clinic_cutover.records force row level security;
revoke all on all tables in schema clinic_cutover from public, anon, authenticated, service_role, app_ledger;

-- Consider a source patient link established only by a unique document match
-- in the same verified export. The source owner is an opaque legacy key.
create view clinic_cutover.draft_index with (security_invoker=true) as
select d.org_id,d.snapshot_id,d.source_key,
  d.payload->>'version_borrador' source_version,
  d.payload->>'id_usuario_propietario' source_owner,
  d.payload->>'actualizado_en' source_updated_at,
  matched.source_patient
from clinic_cutover.records d
left join lateral (
  select case when count(*)=1 then min(p.source_key) end source_patient
  from clinic_cutover.records p
  where p.org_id=d.org_id and p.snapshot_id=d.snapshot_id and p.source_table='public.paciente'
    and p.payload->>'tipo_documento'=d.payload->'contenido'->'paciente'->>'tipo_documento'
    and p.payload->>'numero_documento'=d.payload->'contenido'->'paciente'->>'numero_documento'
    and nullif(btrim(d.payload->'contenido'->'paciente'->>'numero_documento'),'') is not null
    and nullif(btrim(d.payload->'contenido'->'paciente'->>'tipo_documento'),'') is not null
) matched on true
where d.source_table='public.consulta_borrador';
revoke all on clinic_cutover.draft_index from public, anon, authenticated, service_role, app_ledger;

-- These rows explain what the old system did. They do not affect payment,
-- ticket, installment, ledger, invoice or stock balances.
create table public.clinic_payment_allocations (
  org_id uuid not null,
  snapshot_id uuid not null,
  source_key text not null,
  source_sale text not null,
  source_line text not null,
  payment_id uuid not null references public.pos_payments(id),
  ticket_line_id uuid references public.pos_ticket_lines(id),
  plan_id uuid references public.pos_payment_plans(id),
  amount numeric(12,2) not null check (amount > 0),
  origin text not null,
  recorded_at timestamptz not null,
  primary key (org_id,snapshot_id,source_key),
  foreign key (org_id,snapshot_id) references clinic_cutover.snapshots(org_id,id) on delete cascade,
  check ((ticket_line_id is null) <> (plan_id is null))
);

create index clinic_payment_allocations_payment_idx on public.clinic_payment_allocations(org_id,payment_id,snapshot_id);
alter table public.clinic_payment_allocations enable row level security;
alter table public.clinic_payment_allocations force row level security;
revoke all on public.clinic_payment_allocations from public, anon, authenticated, service_role, app_ledger;

create table clinic_cutover.projection_receipts (
  org_id uuid not null,
  snapshot_id uuid not null,
  projection_digest text not null check (projection_digest ~ '^[0-9a-f]{64}$'),
  target_digest text not null check (target_digest ~ '^[0-9a-f]{64}$'),
  projected_rows integer not null check (projected_rows >= 0),
  verified_at timestamptz not null default now(),
  primary key(org_id,snapshot_id),
  foreign key(org_id,snapshot_id) references clinic_cutover.snapshots(org_id,id)
);
create table clinic_cutover.release_events (
  org_id uuid not null,
  request_id uuid not null,
  snapshot_id uuid not null,
  action text not null check(action in ('publish','withdraw')),
  projection_digest text not null,
  recorded_at timestamptz not null default now(),
  primary key(org_id,request_id),
  foreign key(org_id,snapshot_id) references clinic_cutover.projection_receipts(org_id,snapshot_id)
);
alter table clinic_cutover.projection_receipts enable row level security;
alter table clinic_cutover.projection_receipts force row level security;
alter table clinic_cutover.release_events enable row level security;
alter table clinic_cutover.release_events force row level security;
revoke all on clinic_cutover.projection_receipts,clinic_cutover.release_events
  from public,anon,authenticated,service_role,app_ledger;

-- This pointer is deliberately independent of ingest. An old restore can be
-- rehearsed or archived without making it the live allocation read model.
create table public.clinic_allocation_releases (
  org_id uuid primary key,
  snapshot_id uuid not null,
  foreign key (org_id,snapshot_id) references clinic_cutover.projection_receipts(org_id,snapshot_id)
);
alter table public.clinic_allocation_releases enable row level security;
alter table public.clinic_allocation_releases force row level security;
revoke all on public.clinic_allocation_releases from public, anon, authenticated, service_role, app_ledger;
grant select on public.clinic_allocation_releases, public.clinic_payment_allocations to app_ledger;

create policy clinic_allocation_releases_org on public.clinic_allocation_releases for select to app_ledger
  using (org_id::text = current_setting('app.current_org_id', true));
create policy clinic_payment_allocations_org on public.clinic_payment_allocations for select to app_ledger
  using (org_id::text = current_setting('app.current_org_id', true) and exists (
    select 1 from public.clinic_allocation_releases r
    where r.org_id = clinic_payment_allocations.org_id and r.snapshot_id = clinic_payment_allocations.snapshot_id
  ));

-- The public allocation projection preserves the original source line. The
-- receipt tracks the actual destination line and the source payment separately.
create table clinic_cutover.allocation_witness_lines (
  org_id uuid not null,
  snapshot_id uuid not null,
  source_key text not null,
  source_payment text not null,
  target_line_id uuid not null,
  primary key (org_id,snapshot_id,source_key),
  foreign key(org_id,snapshot_id,source_key)
    references public.clinic_payment_allocations(org_id,snapshot_id,source_key) on delete cascade
);

create table clinic_cutover.payment_dispositions (
  org_id uuid not null,
  snapshot_id uuid not null,
  source_payment text not null,
  expected_amount numeric,
  allocated_amount numeric not null,
  disposition text not null check(disposition in ('covered','zero','missing','mismatch','unexpected')),
  primary key(org_id,snapshot_id,source_payment),
  foreign key(org_id,snapshot_id) references clinic_cutover.snapshots(org_id,id) on delete cascade
);

alter table clinic_cutover.allocation_witness_lines enable row level security;
alter table clinic_cutover.allocation_witness_lines force row level security;
alter table clinic_cutover.payment_dispositions enable row level security;
alter table clinic_cutover.payment_dispositions force row level security;
revoke all on clinic_cutover.allocation_witness_lines,clinic_cutover.payment_dispositions
  from public,anon,authenticated,service_role,app_ledger;

-- The expected set comes from confirmed source payments, not from whichever
-- allocations happened to resolve on the destination.
create function clinic_cutover.payment_coverage(records jsonb, stream jsonb)
returns table(source_payment text, expected_amount numeric, allocated_amount numeric, disposition text)
language sql immutable set search_path=pg_catalog as $$
  with payments as (
    select source_key id,(payload::jsonb)->>'id_venta' sale,
      case when (payload::jsonb)->>'monto' ~ '^[0-9]+(\.[0-9]{1,2})?$'
        then ((payload::jsonb)->>'monto')::numeric end amount
    from jsonb_to_recordset(records) as row(source_key text,payload text)
    where (payload::jsonb)->>'estado'='CONFIRMADO'
  ), allocations as (
    select source_payment id,sum(amount) amount,count(distinct sale) sale_count,min(sale) sale,
      bool_and(amount>0 and sale is not null) valid
    from jsonb_to_recordset(stream) as row(source_payment text,sale text,amount numeric)
    group by source_payment
  )
  select coalesce(p.id,a.id),p.amount,coalesce(a.amount,0),
    case when p.id is null then 'unexpected'
         when p.amount=0 and a.id is null then 'zero'
         when a.id is null then 'missing'
         when a.valid and p.amount=a.amount and p.sale=a.sale and a.sale_count=1 then 'covered'
         else 'mismatch' end
  from payments p full outer join allocations a on a.id=p.id
  order by coalesce(p.id,a.id)
$$;
revoke all on function clinic_cutover.payment_coverage(jsonb,jsonb) from public,anon,authenticated,service_role,app_ledger;
