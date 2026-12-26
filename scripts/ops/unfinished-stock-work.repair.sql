-- PREPARED, NOT RUN. Closes the stock work of sales that were voided before voiding did it, for one
-- organization, by the same rule as closeVoidedSaleStockWorkInTx. Stock and money do not change.
-- Run unfinished-stock-work.list.sql first and compare. With finish=rollback it only shows
-- what it would close. Writing needs the owner's approval and `-v finish=commit`:
--   psql -X -v ON_ERROR_STOP=1 -v org='<organization id>' -v finish=rollback -f scripts/ops/unfinished-stock-work.repair.sql
begin;
set local lock_timeout = '5s';
-- The sale first, then its stock work: the order the void and the stock job use.
select count(*) as sales_locked from (
  select t.id from public.pos_tickets t
  join public.stock_work_intents w on w.org_id = t.org_id and w.source = 'pos' and w.source_id = t.id::text
  where t.org_id = :'org' and t.status = 'void' and w.state in ('pending','blocked')
  order by t.id
  for update of t
) locked;
update public.stock_work_intents w
set state = 'superseded', error = null, updated_at = now()
from public.pos_tickets t
where w.org_id = :'org' and w.source = 'pos' and w.state in ('pending','blocked')
  and t.org_id = w.org_id and t.id::text = w.source_id and t.status = 'void'
  and not exists (
    select from public.stk_entries e
    where e.org_id = w.org_id and e.status = 'submitted'
      and (e.id = t.stock_entry_id
        or (e.metadata->>'source' = 'pos' and e.metadata->>'sourceId' = w.source_id))
  )
returning w.source_id, w.state;
:finish;
