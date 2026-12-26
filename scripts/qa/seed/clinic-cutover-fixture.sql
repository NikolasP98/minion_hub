-- Minimal synthetic fixture for the disposable clinic cutover PostgreSQL test.
-- Never apply this file to a shared database or use it as a migration baseline.
do $$ declare fixture_role text; begin
  foreach fixture_role in array array['anon','authenticated','service_role','app_ledger'] loop
    if not exists(select from pg_roles where rolname=fixture_role) then
      execute format('create role %I',fixture_role);
    end if;
  end loop;
end $$;
create table public.organizations (id uuid primary key, kind text not null, status text not null);
create table public.profiles (id uuid primary key, role text not null default 'user');
create table public.organization_members (
  organization_id uuid references public.organizations,
  profile_id uuid references public.profiles,
  role text not null default 'staff',
  primary key(organization_id,profile_id)
);
create table public.crm_contacts (
  id uuid primary key,org_id text not null,display_name text,owner_id uuid,deleted_at timestamptz,custom_fields jsonb default '{}'::jsonb,party_id uuid
);
create table public.parties (id uuid primary key,org_id text not null,doc_number text);
grant select on public.parties to app_ledger;
create table public.pos_tickets (id uuid primary key,org_id text not null,metadata jsonb not null,total numeric not null default 0);
create table public.pos_payments (
  id uuid primary key,org_id text not null,ticket_id uuid not null references public.pos_tickets,amount numeric not null,metadata jsonb not null,
  method text not null default 'cash'
);
create table public.pos_payment_plans (id uuid primary key,org_id text not null,total_amount numeric not null default 0,title text not null default 'Synthetic plan');
create table public.pos_ticket_lines (
  id uuid primary key,org_id text not null,ticket_id uuid not null references public.pos_tickets,
  plan_id uuid references public.pos_payment_plans,total numeric not null default 0,description text not null default 'Synthetic line'
);
grant select on public.pos_payments, public.pos_payment_plans, public.pos_ticket_lines to app_ledger;
grant select on public.crm_contacts to app_ledger;
create table public.fin_products (id uuid primary key, org_id text not null, name text not null, active boolean not null);
grant select on public.fin_products to app_ledger;

create table public.files (
  id text primary key, tenant_id uuid not null, uploaded_by uuid, b2_file_key text not null,
  file_name text not null, content_type text not null, size_bytes bigint not null,
  category text not null, created_at timestamptz not null default now()
);
grant select,update on public.files to app_ledger;
grant select on public.files to authenticated;
alter table public.files enable row level security;
create policy files_fixture_org on public.files for all to app_ledger,authenticated
  using (tenant_id::text=current_setting('app.current_org_id',true));
-- Row locks in the attachment service need UPDATE privilege. The fixture
-- only grants it on this disposable table.
grant update on public.crm_contacts to app_ledger;
create table public.doc_audit_log (
  org_id text not null,ref_type text not null,ref_id uuid not null,op text not null,
  changes jsonb not null, actor_name text, actor_id uuid
);

-- Only table identity is needed by the existing attachment lifecycle triggers.
create table public.sched_bookings (id uuid primary key, org_id text);
create table public.sched_event_types (id uuid primary key, org_id text);
create table public.stk_items (id uuid primary key, org_id text);
create table public.stk_entries (id uuid primary key, org_id text);
create table public.fin_invoices (id uuid primary key, org_id text);

-- Only the authority rows read by the real download route are needed here.
create table public.member_roles (org_id uuid, profile_id uuid, role_key text);
create table public.org_roles (org_id text, key text);
create table public.permission_rules (
  org_id uuid, role_key text, module text, can_view boolean, can_create boolean,
  can_edit boolean, can_delete boolean, can_export boolean, can_manage boolean,
  if_owner boolean, field_level integer,
  primary key(org_id,role_key,module)
);
