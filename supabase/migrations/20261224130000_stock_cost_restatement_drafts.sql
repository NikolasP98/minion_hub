-- Draft journal only. No trigger, active projection, ledger privilege or automatic activation.
create table public.stk_cost_restatement_drafts (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  operation_key uuid not null,
  actor_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  source_hash text not null check (source_hash ~ '^[0-9a-f]{64}$'),
  policy_hash text not null check (policy_hash ~ '^[0-9a-f]{64}$'),
  review_hash text not null check (review_hash ~ '^[0-9a-f]{64}$'),
  review_ref text not null check (length(btrim(review_ref)) between 1 and 120),
  reason text not null check (length(btrim(reason)) between 1 and 1000),
  proposal jsonb not null check (
    jsonb_typeof(proposal) = 'object' and octet_length(proposal::text) <= 4194304
    and proposal ? 'mode' and proposal->>'mode' = 'operational_history_preview_v3'
  ),
  constraint stk_cost_restatement_drafts_operation_uniq unique (org_id, operation_key)
);
--> statement-breakpoint
alter table public.stk_cost_restatement_drafts enable row level security;
alter table public.stk_cost_restatement_drafts force row level security;
revoke all on public.stk_cost_restatement_drafts from public, anon, authenticated, service_role, app_ledger;
grant select, insert on public.stk_cost_restatement_drafts to app_ledger;
create policy stk_cost_draft_org_select on public.stk_cost_restatement_drafts for select to app_ledger
  using (org_id = current_setting('app.current_org_id', true));
create policy stk_cost_draft_actor_insert on public.stk_cost_restatement_drafts for insert to app_ledger
  with check (
    org_id = current_setting('app.current_org_id', true)
    and actor_id::text = current_setting('app.current_profile_id', true)
    and nullif(current_setting('app.simulation_role_key', true), '') is null
  );
--> statement-breakpoint
create function public.stk_cost_reject_journal_mutation_v1() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  raise exception 'stock cost journal is append-only' using errcode='42501';
end
$$;
create trigger stk_cost_draft_no_mutation before update or delete on public.stk_cost_restatement_drafts
  for each row execute function public.stk_cost_reject_journal_mutation_v1();
create trigger stk_cost_draft_no_truncate before truncate on public.stk_cost_restatement_drafts
  for each statement execute function public.stk_cost_reject_journal_mutation_v1();
--> statement-breakpoint
-- The snapshot is invoker/tenant scoped. Preserve PostgreSQL numeric text and
-- quantity fields in the hash. Only return IDs, dates and value vectors used
-- by the draft validator. Booking, party and invoice bodies are never loaded.
create function public.stk_cost_draft_basis_v3(p_org text, p_items uuid[], p_receipts uuid[])
returns table (basis jsonb, source_hash text)
language sql stable security invoker set search_path = '' set timezone = 'UTC'
as $$
  with
  items as (
    select i.id,i.sku,i.code,i.uom,i.is_stock_item,i.valuation_method,i.archived_at,i.updated_at,
      i.consumption_uom,i.units_per_stock_uom::text,i.subunits_per_stock_uom::text,i.default_supplier_party_id,i.fin_product_id
      from public.stk_items i where i.org_id=p_org and i.id=any(p_items)
        and p_org=current_setting('app.current_org_id', true)
  ),
  ledger as (
    select l.id,l.item_id,l.warehouse_id,l.entry_id,l.qty_delta::text,l.qty_after::text,
      l.value_delta::text,l.valuation_rate::text,l.posted_at
      from public.stk_ledger l join items i on i.id=l.item_id where l.org_id=p_org
  ),
  scoped_skips as (
    select s.entry_id from public.stk_checkpoint_skips s join items i on i.id=s.item_id
      where s.org_id=p_org
  ),
  entries as (
    select e.id,e.human_id,e.type,e.status,e.party_id,e.posted_at,e.physical_at,e.updated_at,
      e.metadata->>'source' as source_kind, e.metadata->>'sourceId' as source_id,
      e.metadata->>'countedAt' as recorded_counted_at,
      case when e.metadata->'reconciliation' not in ('null'::jsonb,'false'::jsonb,'""'::jsonb,'0'::jsonb)
        then encode(sha256(convert_to((e.metadata->'reconciliation')::text,'UTF8')),'hex') end as reconciliation_sha256,
      encode(sha256(convert_to(e.metadata::text,'UTF8')),'hex') as metadata_sha256
      from public.stk_entries e where e.org_id=p_org and
      (e.id=any(p_receipts) or e.id in (select entry_id from ledger)
        or e.id in (select entry_id from scoped_skips)) and exists (select from items)
  ),
  lines as (
    select l.id,l.entry_id,l.item_id,l.from_warehouse_id,l.to_warehouse_id,l.qty::text,l.rate::text,l.uom,l.line_no
      from public.stk_entry_lines l join entries e on e.id=l.entry_id where l.org_id=p_org
  ),
  bins as (
    select b.item_id,b.warehouse_id,b.qty::text,b.valuation_rate::text,b.updated_at
      from public.stk_bins b join items i on i.id=b.item_id where b.org_id=p_org
  ),
  accruals as (
    select a.id,a.item_id,a.warehouse_id,a.fin_product_id,a.qty::text,a.qty_consumption::text,a.source,a.source_id,a.status,
      a.est_unit_cost::text,a.est_value::text,a.realized_qty::text,a.realized_value::text,a.realized_entry_id,
      a.created_at,a.realized_at,a.released_at,a.updated_at
      from public.stk_accruals a join items i on i.id=a.item_id where a.org_id=p_org
  ),
  warehouses as (
    select w.id,w.name,w.is_default,w.parent_id,w.archived_at,w.created_at,w.updated_at from public.stk_warehouses w where w.org_id=p_org
      and w.id in (select warehouse_id from ledger union select warehouse_id from bins union select warehouse_id from accruals
        union select from_warehouse_id from lines union select to_warehouse_id from lines
        union select m.warehouse_id from public.stk_count_lines m
          where m.org_id=p_org and m.item_id in (select id from items))
  ),
  links as (
    select a.object_id, a.file_id, a.linked_at, f.size_bytes::text, f.content_type,
      encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex') as file_fingerprint,
      s.state as attachment_state,s.upload_expires_at,
      case when s.file_id is not null then
        encode(sha256(convert_to(to_jsonb(s)::text,'UTF8')),'hex') end as attachment_fingerprint
      from public.attachment_links a join entries e on e.id=a.object_id
      join public.files f on f.id=a.file_id and f.tenant_id::text=p_org
      left join public.attachment_file_state s on s.file_id=f.id and s.org_id=p_org
      where a.org_id=p_org and a.object_type='stk_entry' and a.object_id=any(p_receipts)
  ),
  x as (
    select jsonb_build_object(
      'version','stock-cost-source-v3',
      'items',coalesce((select jsonb_agg(to_jsonb(i) order by id) from items i),'[]'),
      'ledger',coalesce((select jsonb_agg(to_jsonb(l) || jsonb_build_object('id',l.id::text) order by id) from ledger l),'[]'),
      'entries',coalesce((select jsonb_agg(to_jsonb(e) order by id) from entries e),'[]'),
      'lines',coalesce((select jsonb_agg(to_jsonb(l) order by id) from lines l),'[]'),
      'bins',coalesce((select jsonb_agg(to_jsonb(b) order by item_id,warehouse_id) from bins b),'[]'),
      'warehouses',coalesce((select jsonb_agg(to_jsonb(w) order by id) from warehouses w),'[]'),
      'accruals',coalesce((select jsonb_agg(to_jsonb(a) order by id) from accruals a),'[]'),
      'links',coalesce((select jsonb_agg(to_jsonb(a) order by object_id,file_id) from links a),'[]'),
      'counts',coalesce((select jsonb_agg(to_jsonb(c) order by c.id,c.line_id) from (
        select k.id,m.id as line_id,m.item_id,m.warehouse_id,k.status,k.counted_at,k.locked_at,
          k.created_by,k.locked_by,
          k.adjustment_entry_id,k.metadata->>'backfillOf' as backfill_of,
          encode(sha256(convert_to(k.metadata::text,'UTF8')),'hex') as metadata_sha256,
          m.counted_qty::text,m.system_qty::text
          from public.stk_counts k join public.stk_count_lines m on m.org_id=k.org_id and m.count_id=k.id
          where k.org_id=p_org and m.item_id in (select id from items)
      ) c),'[]'),
      'skips',coalesce((select jsonb_agg(
        jsonb_build_object('id',s.id::text,'entry_id',s.entry_id,'entry_line_id',s.entry_line_id,
          'count_line_id',s.count_line_id,'item_id',s.item_id,'warehouse_id',s.warehouse_id,
          'qty_delta',s.qty_delta::text,'phase',s.phase,'physical_at',s.physical_at,'created_at',s.created_at,
          'checkpoint_counted_at',k.counted_at,'checkpoint_locked_at',k.locked_at) order by s.id)
        from public.stk_checkpoint_skips s
        left join public.stk_count_lines m on m.org_id=s.org_id and m.id=s.count_line_id
          and m.item_id=s.item_id and m.warehouse_id=s.warehouse_id
        left join public.stk_counts k on k.org_id=m.org_id and k.id=m.count_id
          and k.warehouse_id=m.warehouse_id and k.status='locked'
        where s.org_id=p_org and (s.item_id in (select id from items)
          or s.entry_id in (select id from entries))),'[]'),
      'corrections',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'source',c.source_entry_id,
        'replacement',c.replacement_entry_id) order by c.id) from public.stk_corrections c
        where c.org_id=p_org and (c.source_entry_id in (select id from entries)
           or c.replacement_entry_id in (select id from entries))),'[]'),
      'timezone',(select f.timezone from public.fin_settings f where f.org_id=p_org)
    ) as basis
    where p_org=current_setting('app.current_org_id', true)
  )
  select x.basis,encode(sha256(convert_to(x.basis::text,'UTF8')),'hex') from x
$$;
--> statement-breakpoint
revoke all on function public.stk_cost_draft_basis_v3(text,uuid[],uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.stk_cost_draft_basis_v3(text,uuid[],uuid[]) to app_ledger;
