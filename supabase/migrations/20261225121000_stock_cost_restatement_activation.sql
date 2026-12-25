-- Expand only. No existing rows are activated or updated by this migration.
alter table public.stk_cost_restatement_drafts add constraint stk_cost_draft_org_id_uniq unique(org_id,id);
create table public.stk_cost_activations (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  draft_id uuid not null,
  operation_key uuid not null,
  actor_id uuid not null,
  source_hash text not null check (source_hash ~ '^[0-9a-f]{64}$'),
  policy_hash text not null check (policy_hash ~ '^[0-9a-f]{64}$'),
  accounting_timezone text not null,
  checked_periods text[] not null,
  intent_hash text not null check (intent_hash ~ '^[0-9a-f]{64}$'),
  reader_evidence jsonb not null check (jsonb_typeof(reader_evidence) = 'object'),
  activated_at timestamptz not null default clock_timestamp(),
  unique (org_id,id),
  unique (org_id,draft_id),
  unique (org_id,operation_key),
  foreign key(org_id,draft_id) references public.stk_cost_restatement_drafts(org_id,id)
);
create table public.stk_cost_active_items (
  org_id text not null,
  activation_id uuid not null,
  item_id uuid not null references public.stk_items(id),
  primary key (org_id,item_id),
  unique (org_id,activation_id,item_id),
  foreign key(org_id,activation_id) references public.stk_cost_activations(org_id,id)
);
create table public.stk_cost_value_overlays (
  org_id text not null,
  activation_id uuid not null,
  item_id uuid not null,
  kind text not null check (kind in ('ledger','line','bin','accrual')),
  source_key text not null check (length(source_key) between 1 and 80),
  before_values jsonb not null check(jsonb_typeof(before_values)='array'),
  after_values jsonb not null check(jsonb_typeof(after_values)='array'),
  primary key (org_id,kind,source_key),
  foreign key(org_id,activation_id,item_id) references public.stk_cost_active_items(org_id,activation_id,item_id)
);
--> statement-breakpoint
alter table public.stk_cost_activations enable row level security;
alter table public.stk_cost_activations force row level security;
alter table public.stk_cost_active_items enable row level security;
alter table public.stk_cost_active_items force row level security;
alter table public.stk_cost_value_overlays enable row level security;
alter table public.stk_cost_value_overlays force row level security;
revoke all on public.stk_cost_activations,public.stk_cost_active_items,public.stk_cost_value_overlays from public,anon,authenticated,service_role,app_ledger;
grant select,insert on public.stk_cost_activations,public.stk_cost_active_items,public.stk_cost_value_overlays to app_ledger;
-- The trigger owner can see only the guard table through its own policy.
-- Old client roles need no new marker SELECT grant.
create policy stk_cost_activation_read on public.stk_cost_activations for select to app_ledger
  using (org_id=current_setting('app.current_org_id',true));
create policy stk_cost_activation_insert on public.stk_cost_activations for insert to app_ledger
  with check (org_id=current_setting('app.current_org_id',true) and actor_id::text=current_setting('app.current_profile_id',true)
    and nullif(current_setting('app.simulation_role_key',true),'') is null);
create policy stk_cost_active_items_guard_read on public.stk_cost_active_items for select to current_user
  using (true);
create policy stk_cost_active_items_read on public.stk_cost_active_items for select to app_ledger
  using (org_id=current_setting('app.current_org_id',true));
create policy stk_cost_active_items_insert on public.stk_cost_active_items for insert to app_ledger
  with check (org_id=current_setting('app.current_org_id',true) and exists(
    select from public.stk_cost_activations a where a.org_id=stk_cost_active_items.org_id
      and a.id=stk_cost_active_items.activation_id and a.actor_id::text=current_setting('app.current_profile_id',true)
  ) and exists (
    select from public.stk_items i where i.org_id=stk_cost_active_items.org_id and i.id=stk_cost_active_items.item_id));
create policy stk_cost_value_read on public.stk_cost_value_overlays for select to app_ledger
  using (org_id=current_setting('app.current_org_id',true));
create policy stk_cost_value_insert on public.stk_cost_value_overlays for insert to app_ledger
  with check (org_id=current_setting('app.current_org_id',true) and exists(
    select from public.stk_cost_activations a where a.org_id=stk_cost_value_overlays.org_id
      and a.id=stk_cost_value_overlays.activation_id and a.actor_id::text=current_setting('app.current_profile_id',true)));
--> statement-breakpoint
do $$
declare journal text;
begin
  foreach journal in array array['stk_cost_activations','stk_cost_active_items','stk_cost_value_overlays'] loop
    execute format('create trigger stk_cost_no_mutation before update or delete on public.%I
      for each row execute function public.stk_cost_reject_journal_mutation_v1()',journal);
    execute format('create trigger stk_cost_no_truncate before truncate on public.%I
      for each statement execute function public.stk_cost_reject_journal_mutation_v1()',journal);
  end loop;
end
$$;
--> statement-breakpoint
-- Fail at commit if an activation header did not materialize its entire reviewed
-- item/overlay roster. The service rechecks each row's ownership and exact basis.
create function public.stk_cost_assert_complete_activation_v1() returns trigger
language plpgsql security invoker set search_path='' as $$
declare reviewed jsonb;
begin
  select d.proposal into reviewed from public.stk_cost_restatement_drafts d
    where d.org_id=new.org_id and d.id=new.draft_id and d.actor_id=new.actor_id
      and d.source_hash=new.source_hash and d.policy_hash=new.policy_hash;
  if reviewed is null or
    (select count(*) from public.stk_cost_active_items i where i.org_id=new.org_id and i.activation_id=new.id)
      is distinct from jsonb_array_length(reviewed->'scope')::bigint or
    exists (select from jsonb_array_elements(reviewed->'scope') s where not exists (
      select from public.stk_cost_active_items i where i.org_id=new.org_id and i.activation_id=new.id
        and i.item_id::text=s->>'itemId')) or
    (select count(*) from public.stk_cost_value_overlays o where o.org_id=new.org_id and o.activation_id=new.id)
      is distinct from jsonb_array_length(reviewed->'changes')::bigint or
    exists (select from jsonb_array_elements(reviewed->'changes') c where not exists (
      select from public.stk_cost_value_overlays o where o.org_id=new.org_id and o.activation_id=new.id
        and o.kind=c->>'kind' and o.source_key=c->>'key' and o.before_values=c->'before' and o.after_values=c->'after')) then
    raise exception 'stock cost activation is incomplete' using errcode='23514';
  end if;
  return null;
end
$$;
create constraint trigger stk_cost_activation_complete
  after insert on public.stk_cost_activations deferrable initially deferred
  for each row execute function public.stk_cost_assert_complete_activation_v1();

-- Append-only includes the roster: after commit, each approved child key is
-- already present and unique. Extra stock items and values cannot be appended.
create function public.stk_cost_admit_activation_child_v1() returns trigger
language plpgsql security invoker set search_path='' as $$
declare reviewed jsonb;
begin
  select d.proposal into reviewed from public.stk_cost_activations a
    join public.stk_cost_restatement_drafts d on d.org_id=a.org_id and d.id=a.draft_id
    where a.org_id=new.org_id and a.id=new.activation_id;
  if tg_table_name='stk_cost_active_items' then
    if not exists (select from jsonb_array_elements(reviewed->'scope') s
      where s->>'itemId'=new.item_id::text) then
      raise exception 'stock cost item is outside the reviewed activation' using errcode='23514';
    end if;
  else
    if not exists (select from jsonb_array_elements(reviewed->'changes') c
      where c->>'kind'=new.kind and c->>'key'=new.source_key
        and c->'before'=new.before_values and c->'after'=new.after_values) or
      (case new.kind
        when 'ledger' then exists (select from public.stk_ledger l where l.org_id=new.org_id and l.item_id=new.item_id and l.id::text=new.source_key)
        when 'line' then exists (select from public.stk_entry_lines l where l.org_id=new.org_id and l.item_id=new.item_id and l.id::text=new.source_key)
        when 'bin' then exists (select from public.stk_bins b where b.org_id=new.org_id and b.item_id=new.item_id and b.item_id::text||':'||b.warehouse_id::text=new.source_key)
        when 'accrual' then new.before_values->2=new.after_values->2 and exists (select from public.stk_accruals c where c.org_id=new.org_id and c.item_id=new.item_id and c.id::text=new.source_key)
        else false end) is not true then
      raise exception 'stock cost value is outside the reviewed activation' using errcode='23514';
    end if;
  end if;
  return new;
end
$$;
create trigger stk_cost_admit_active_item before insert on public.stk_cost_active_items
  for each row execute function public.stk_cost_admit_activation_child_v1();
create trigger stk_cost_admit_value_overlay before insert on public.stk_cost_value_overlays
  for each row execute function public.stk_cost_admit_activation_child_v1();
--> statement-breakpoint
create view public.stk_cost_ledger_v1 with (security_invoker=true) as
  select l.id,l.org_id,l.item_id,l.warehouse_id,l.entry_id,l.qty_delta,l.qty_after,l.posted_at,
    l.valuation_rate as as_posted_valuation_rate,l.value_delta as as_posted_value_delta,
    coalesce((o.after_values->>1)::numeric,l.valuation_rate) as valuation_rate,
    coalesce((o.after_values->>0)::numeric,l.value_delta) as value_delta,
    exists(select from public.stk_cost_active_items s where s.org_id=l.org_id and s.item_id=l.item_id) as cost_managed
  from public.stk_ledger l left join public.stk_cost_value_overlays o
    on o.org_id=l.org_id and o.kind='ledger' and o.item_id=l.item_id and o.source_key=l.id::text;
create view public.stk_cost_lines_v1 with (security_invoker=true) as
  select l.id,l.org_id,l.entry_id,l.item_id,l.qty,l.uom,l.from_warehouse_id,l.to_warehouse_id,l.line_no,
    l.rate as as_posted_rate,coalesce((o.after_values->>0)::numeric,l.rate) as rate
  from public.stk_entry_lines l left join public.stk_cost_value_overlays o
    on o.org_id=l.org_id and o.kind='line' and o.item_id=l.item_id and o.source_key=l.id::text;
create view public.stk_cost_accruals_v1 with (security_invoker=true) as
  select a.id,a.org_id,a.item_id,a.warehouse_id,a.source,a.source_id,a.status,a.qty,a.qty_consumption,
    a.realized_entry_id,a.realized_qty,a.created_at,a.realized_at,a.released_at,
    a.est_unit_cost as as_posted_est_unit_cost,a.est_value as as_posted_est_value,
    a.realized_value as as_posted_realized_value,
    coalesce((o.after_values->>0)::numeric,a.est_unit_cost) as est_unit_cost,
    coalesce((o.after_values->>1)::numeric,a.est_value) as est_value,
    a.realized_value as realized_value
  from public.stk_accruals a left join public.stk_cost_value_overlays o
    on o.org_id=a.org_id and o.kind='accrual' and o.item_id=a.item_id and o.source_key=a.id::text;
-- The original movement sum is the as-posted carrying amount after an overlay.
-- Latest raw rate is not as-posted carry after a new issue uses the effective rate.
create view public.stk_cost_bins_report_v1 with (security_invoker=true) as
  select b.org_id,b.item_id,b.warehouse_id,b.qty,b.updated_at,
    case when i.item_id is null then b.valuation_rate
         when b.qty = 0 then 0::numeric
         else trim_scale(l.posted_value / b.qty) end as valuation_rate,
    case when i.item_id is null then b.qty * b.valuation_rate
         else l.posted_value end as as_posted_value,
    b.valuation_rate as operational_rate
  from public.stk_bins b left join public.stk_cost_active_items i
    on i.org_id=b.org_id and i.item_id=b.item_id
  left join lateral (
    select coalesce(sum(t.value_delta),0) as posted_value
    from public.stk_ledger t where i.item_id is not null and
      t.org_id=b.org_id and t.item_id=b.item_id and t.warehouse_id=b.warehouse_id
  ) l on true;
revoke all on public.stk_cost_ledger_v1,public.stk_cost_lines_v1,public.stk_cost_accruals_v1,public.stk_cost_bins_report_v1 from public,anon,authenticated,service_role;
grant select on public.stk_cost_ledger_v1,public.stk_cost_lines_v1,public.stk_cost_accruals_v1,public.stk_cost_bins_report_v1 to app_ledger;
--> statement-breakpoint
-- Use one canonical encoding in the review export and activation transaction.
create function public.stk_cost_policy_fingerprint_v1(p_org text) returns text
language sql stable security invoker set search_path='' set timezone='UTC' as $$
  select encode(sha256(convert_to(jsonb_build_object(
    'version','stock-cost-policy-v2',
    'receipt_policy',(select to_jsonb(p) from public.org_lock_policy p where p.org_id=p_org),
    'external_locks',(select jsonb_agg(to_jsonb(x) order by x.id) from public.org_record_locks x where x.org_id=p_org and x.lifted_at is null),
    'accounting_periods',(select jsonb_agg(to_jsonb(m) order by m.period) from public.pos_period_locks m where m.org_id=p_org),
    'timezone',(select f.timezone from public.fin_settings f where f.org_id=p_org)
  )::text,'UTF8')),'hex') where p_org=current_setting('app.current_org_id',true)
$$;
revoke all on function public.stk_cost_policy_fingerprint_v1(text) from public,anon,authenticated,service_role;
grant execute on function public.stk_cost_policy_fingerprint_v1(text) to app_ledger;
--> statement-breakpoint
-- A participating late row writer refuses instead of waiting while holding a
-- row lock. The owner must repeat the operation after the other txn commits.
create function public.stk_cost_source_writer_v1() returns trigger
language plpgsql security invoker set search_path='' as $$
declare old_org text; new_org text;
begin
  if tg_table_name='files' then
    -- File writers need not have SELECT on the attachment table. Serialize
    -- metadata changes tenant-wide rather than inferring links through RLS.
    if tg_op <> 'INSERT' then old_org:=old.tenant_id::text; end if;
    if tg_op <> 'DELETE' then new_org:=new.tenant_id::text; end if;
  elsif tg_table_name='attachment_links' then
    if tg_op <> 'INSERT' and old.object_type='stk_entry' then old_org:=old.org_id; end if;
    if tg_op <> 'DELETE' and new.object_type='stk_entry' then new_org:=new.org_id; end if;
  else
    if tg_op <> 'INSERT' then old_org:=old.org_id; end if;
    if tg_op <> 'DELETE' then new_org:=new.org_id; end if;
  end if;
  -- Source writers can coexist. Only a restatement takes the exclusive freeze.
  if (old_org is not null and not pg_try_advisory_xact_lock_shared(hashtextextended('minion:stock-cost-source:v1:'||lower(old_org),0))) or
     (new_org is not null and new_org is distinct from old_org and
      not pg_try_advisory_xact_lock_shared(hashtextextended('minion:stock-cost-source:v1:'||lower(new_org),0))) then
    raise exception 'stock restatement source busy' using errcode='55P03';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end
$$;
create trigger stk_cost_evidence_links_gate before insert or update or delete on public.attachment_links for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_evidence_files_gate before update or delete on public.files for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_evidence_file_state_gate before insert or update or delete on public.attachment_file_state for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_finance_tz_gate before insert or update of timezone or delete on public.fin_settings for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_period_gate before insert or update or delete on public.pos_period_locks for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_record_policy_gate before insert or update or delete on public.org_lock_policy for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_external_lock_gate before insert or update or delete on public.org_record_locks for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_entry_basis_gate before insert or update or delete on public.stk_entries for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_item_basis_gate before insert or update or delete on public.stk_items for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_warehouse_basis_gate before insert or update or delete on public.stk_warehouses for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_correction_basis_gate before insert on public.stk_corrections for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_count_basis_gate before insert or update or delete on public.stk_counts for each row execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_count_line_basis_gate before insert or update or delete on public.stk_count_lines for each row execute function public.stk_cost_source_writer_v1();
-- Queued stock work is not in the capture, so activation needs an empty queue. Most producers do
-- not take the stock lock: refuse a row becoming unfinished during a restatement. Finishing one is
-- never refused.
create trigger stk_cost_intent_queue_gate before insert on public.stock_work_intents
  for each row when (new.state in ('pending','blocked')) execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_intent_requeue_gate before update of state on public.stock_work_intents
  for each row when (old.state not in ('pending','blocked') and new.state in ('pending','blocked'))
  execute function public.stk_cost_source_writer_v1();
create trigger stk_cost_skip_basis_gate before insert or update or delete on public.stk_checkpoint_skips for each row execute function public.stk_cost_source_writer_v1();
--> statement-breakpoint
-- Guard old binaries and non-participating stock writes for activated items.
-- The stock gate is held BEFORE testing visibility of activation. A transaction
-- racing the activation already holding a row lock receives a retryable error.
create function public.stk_cost_operational_writer_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare o text; i uuid;
begin
  if tg_op='DELETE' then o:=old.org_id; i:=old.item_id;
  else o:=new.org_id; i:=new.item_id;
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('minion:stock-write:v1:'||lower(o),0)) then
    raise exception 'stock source busy' using errcode='55P03';
  end if;
  if tg_op='UPDATE' and (new.org_id,new.item_id) is distinct from (old.org_id,old.item_id) then
    if not pg_try_advisory_xact_lock(hashtextextended('minion:stock-write:v1:'||lower(old.org_id),0)) then
      raise exception 'stock source busy' using errcode='55P03';
    end if;
    if exists(select from public.stk_cost_active_items s where s.org_id=old.org_id and s.item_id=old.item_id) then
      raise exception 'cannot relocate activated stock source' using errcode='55000';
    end if;
  end if;
  if exists(select from public.stk_cost_active_items s where s.org_id=o and s.item_id=i)
    and (
      current_setting('role',true) is distinct from 'app_ledger'
      or current_setting('app.stk_cost_projection_v3',true) is distinct from o
      or (tg_table_name='stk_ledger' and tg_op <> 'INSERT')
    ) then
    raise exception 'stock projection version required' using errcode='55000';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end
$$;
revoke execute on function public.stk_cost_operational_writer_v1() from public,anon,authenticated,service_role,app_ledger;
create trigger stk_cost_ledger_writer_gate before insert or update or delete on public.stk_ledger for each row execute function public.stk_cost_operational_writer_v1();
create trigger stk_cost_bin_writer_gate before insert or update or delete on public.stk_bins for each row execute function public.stk_cost_operational_writer_v1();
create trigger stk_cost_line_writer_gate before insert or update or delete on public.stk_entry_lines for each row execute function public.stk_cost_operational_writer_v1();
create trigger stk_cost_accrual_writer_gate before insert or update or delete on public.stk_accruals for each row execute function public.stk_cost_operational_writer_v1();
--> statement-breakpoint
-- A parent row has no item_id. Resolve only its tenant and entry edges from
-- OLD/NEW, using the existing non-superuser migration owner's unfiltered view.
-- Do not set the caller's tenant GUC, even locally within this function.
create function public.stk_cost_comparison_parent_writer_v3() returns trigger
language plpgsql security definer set search_path='' as $$
declare o text; e uuid; old_e uuid; old_o text; scoped_org text; scoped_entry uuid; active boolean;
begin
  if tg_op <> 'INSERT' then
    old_o := old.org_id;
    if tg_table_name='stk_entries' then old_e := old.id;
    else old_e := old.adjustment_entry_id;
    end if;
  end if;
  if tg_op <> 'DELETE' then
    o := new.org_id;
    if tg_table_name='stk_entries' then e := new.id;
    else e := new.adjustment_entry_id;
    end if;
  end if;

  -- New entry parents cannot be comparison sources until their legs exist;
  -- the line/ledger triggers already serialize subsequent child inserts.
  -- Unlinked count drafts cannot change the adjustment classifier.
  if (tg_table_name='stk_entries' and tg_op='INSERT') or (e is null and old_e is null) then
    if tg_op='DELETE' then return old; end if;
    return new;
  end if;
  if (old_e is not null and not pg_try_advisory_xact_lock(
        hashtextextended('minion:stock-write:v1:'||lower(old_o),0))) or
     (e is not null and (old_e is null or o is distinct from old_o) and not pg_try_advisory_xact_lock(
        hashtextextended('minion:stock-write:v1:'||lower(o),0))) then
    raise exception 'stock source busy' using errcode='55P03';
  end if;

  -- Canonical postgres already has BYPASSRLS. If the definer ever loses
  -- unfiltered access, refuse instead of misreading a hidden active edge as
  -- absent. This check changes neither privileges nor table RLS settings.
  if pg_catalog.row_security_active('public.stk_entry_lines'::pg_catalog.regclass)
     or pg_catalog.row_security_active('public.stk_ledger'::pg_catalog.regclass)
     or pg_catalog.row_security_active('public.stk_cost_active_items'::pg_catalog.regclass) then
    raise exception 'stock comparison guard requires unfiltered source visibility' using errcode='55000';
  end if;

  -- For an entry UPDATE/DELETE the old edge owns any existing children. The
  -- entry's org/id cannot be changed once any of those children are active.
  -- A count may create a new edge, so check both its old and new parents.
  for scoped_org,scoped_entry in
    select x.org_id,x.entry_id from (values(old_o,old_e),(o,e)) as x(org_id,entry_id)
      where x.entry_id is not null group by 1,2
  loop
    select (
      exists(select from public.stk_entry_lines l
        join public.stk_cost_active_items s on s.org_id=l.org_id and s.item_id=l.item_id
        where l.org_id=scoped_org and l.entry_id=scoped_entry)
      or exists(select from public.stk_ledger l
        join public.stk_cost_active_items s on s.org_id=l.org_id and s.item_id=l.item_id
        where l.org_id=scoped_org and l.entry_id=scoped_entry)
    ) into active;
    if not active then continue; end if;
    if tg_table_name='stk_counts' then
      raise exception 'cannot relink active stock comparison evidence' using errcode='55000';
    end if;
    if current_setting('role',true) is distinct from 'app_ledger'
       or current_setting('app.stk_cost_projection_v3',true) is distinct from scoped_org then
      raise exception 'stock projection version required' using errcode='55000';
    end if;
    if tg_op='DELETE' then
      if old.status <> 'draft' then
        raise exception 'cannot delete active stock comparison evidence' using errcode='55000';
      end if;
    else
      if (new.org_id,new.id) is distinct from (old.org_id,old.id)
        or (old.status='draft' and new.status not in ('draft','submitted') and not (
          -- A draft that never moved stock may be cancelled, changing nothing else.
          new.status='cancelled'
          and (to_jsonb(new) - array['status','updated_at']) = (to_jsonb(old) - array['status','updated_at'])
          and not exists(select from public.stk_ledger l where l.org_id=old.org_id and l.entry_id=old.id)
        ))
        or (old.status <> 'draft' and (
          (to_jsonb(new) - array['status','updated_at']) is distinct from
            (to_jsonb(old) - array['status','updated_at'])
          or (new.status is distinct from old.status and not (old.status='submitted' and new.status='cancelled'))
        )) then
        raise exception 'cannot change active stock comparison evidence' using errcode='55000';
      end if;
    end if;
  end loop;
  if tg_op='DELETE' then return old; end if;
  return new;
end
$$;
revoke execute on function public.stk_cost_comparison_parent_writer_v3() from public,anon,authenticated,service_role,app_ledger;
-- TODO(handoff): qualify these parent/count guards, pre-activation lifecycle,
-- and role/tenant restoration on actual PG17 roles before admission. See
-- minion-meta proposals/2026-12-07-hub-audited-historical-stock-cost-restatement.md.
create trigger stk_cost_entry_comparison_gate before update or delete on public.stk_entries
  for each row execute function public.stk_cost_comparison_parent_writer_v3();
create trigger stk_cost_count_comparison_gate before insert or update or delete on public.stk_counts
  for each row execute function public.stk_cost_comparison_parent_writer_v3();
