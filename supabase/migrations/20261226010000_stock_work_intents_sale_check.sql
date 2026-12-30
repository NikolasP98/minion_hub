-- Expand-only. The one rule for "is any stock of this sale still out", used by the void, the stock job
-- and scripts/ops/unfinished-stock-work.*.sql. It answers with the first of these that is true:
--   posted   an issue of the sale is still posted
--   missing  an issue that posted has lines whose movement is not on record, so nothing proves a return
--   partial  the movements on record did not all come back
--   back     nothing was issued, or all of it came back or was accounted for by a locked count
create function public.pos_sale_stock_state_v1(p_org text, p_ticket text) returns text
language sql stable set search_path = '' as $$
  with stamped as (
    select t.stock_entry_id as id from public.pos_tickets t
    where t.org_id = p_org and t.id::text = p_ticket and t.stock_entry_id is not null
  ), issues as (
    select e.id, e.status,
      -- Only a posted entry can be stamped or cancelled; a draft that never posted has no movements.
      e.posted_at is not null or (e.status = 'cancelled' and e.id = (select s.id from stamped s)) as was_posted
    from public.stk_entries e
    where e.org_id = p_org
      and (e.id = (select s.id from stamped s)
        or (e.metadata->>'source' = 'pos' and e.metadata->>'sourceId' = p_ticket))
  ), lines as (
    select n.entry_id, n.item_id, n.from_warehouse_id as warehouse_id, sum(n.qty) as qty
    from public.stk_entry_lines n join issues i on i.id = n.entry_id
    where n.org_id = p_org
    group by n.entry_id, n.item_id, n.from_warehouse_id
  ), moved as (
    select l.entry_id, l.item_id, l.warehouse_id, l.qty_delta, true as in_ledger
    from public.stk_ledger l join issues i on i.id = l.entry_id
    where l.org_id = p_org
    union all
    -- A movement that a locked count already held: on posting (submit) or on its return (cancel).
    select k.entry_id, k.item_id, k.warehouse_id, k.qty_delta, k.phase = 'cancel'
    from public.stk_checkpoint_skips k join issues i on i.id = k.entry_id
    join public.stk_count_lines n on n.org_id = k.org_id and n.id = k.count_line_id
      and n.item_id = k.item_id and n.warehouse_id = k.warehouse_id
    join public.stk_counts c on c.org_id = n.org_id and c.id = n.count_id
      and c.status = 'locked' and c.counted_at >= k.physical_at
    where k.org_id = p_org
  )
  select case
    when exists (select from issues i where i.status = 'submitted') then 'posted'
    when exists (select from stamped s where not exists (select from issues i where i.id = s.id))
      or exists (
        select from issues i where i.was_posted
          and not exists (select from lines n where n.entry_id = i.id))
      or exists (
        select from issues i join lines n on n.entry_id = i.id
        where i.was_posted and n.qty is distinct from (
          select -sum(m.qty_delta) from moved m
          where m.entry_id = n.entry_id and m.item_id = n.item_id
            and m.warehouse_id = n.warehouse_id and m.qty_delta < 0))
      then 'missing'
    when exists (
        select from moved m where m.in_ledger
        group by m.entry_id, m.item_id, m.warehouse_id having sum(m.qty_delta) <> 0)
      then 'partial'
    else 'back'
  end
$$;
create function public.pos_sale_stock_is_back_v1(p_org text, p_ticket text) returns boolean
language sql stable set search_path = '' as $$
  select public.pos_sale_stock_state_v1(p_org, p_ticket) = 'back'
$$;
-- By name as well: new functions are granted to the API roles by default, not only to public.
revoke all on function public.pos_sale_stock_state_v1(text, text),
  public.pos_sale_stock_is_back_v1(text, text) from public, anon, authenticated, service_role;
grant execute on function public.pos_sale_stock_state_v1(text, text),
  public.pos_sale_stock_is_back_v1(text, text) to app_ledger;
