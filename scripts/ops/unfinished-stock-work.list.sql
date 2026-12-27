-- READ ONLY. Lists stock work that nobody is working on any more, with what should close each row.
-- Work whose job is still queued or running is not listed. No customer or staff data in the result.
-- Run as the migration owner:
--   psql -X -v ON_ERROR_STOP=1 -f scripts/ops/unfinished-stock-work.list.sql
begin transaction read only;
select w.org_id, w.source, w.source_id, w.state, w.error, w.job_id, j.status as job_status, w.updated_at,
  case
    when w.source = 'pos' and t.status = 'void'
      then case public.pos_sale_stock_state_v1(w.org_id, w.source_id)
        when 'back' then 'voided_sale: closed by unfinished-stock-work.repair.sql'
        when 'posted' then 'voided_sale_stock_out: its stock issue is still posted; a person cancels it, then runs the repair'
        when 'partial' then 'voided_sale_partly_back: only part of its stock came back; a person returns or counts the rest, then closes the row'
        else 'voided_sale_no_evidence: its stock issue posted but its movements are not all on record; a person counts the stock, then closes the row'
      end
    when coalesce(t.id, b.id) is null
      then 'source_missing: a person checks the ledger, then closes the row'
    when w.state = 'pending' and j.id is null
      then 'job_missing: queue the same work again'
    when w.state = 'pending'
      then 'job_ended: read the error of the job, then queue the same work again'
    when w.error = 'invalid_stock_intent'
      then 'invalid_work: a person corrects or closes the row'
    when w.source = 'booking'
      then 'blocked_booking: closed when the visit is completed, cancelled or its service is corrected'
    else 'blocked_sale: closed when its stock is posted in full or the sale is voided; a sale charged short stays listed'
  end as closes_with
from public.stock_work_intents w
left join public.bg_jobs j on j.id = w.job_id and j.tenant_id = w.org_id
left join public.pos_tickets t on w.source = 'pos' and t.org_id = w.org_id and t.id::text = w.source_id
left join public.sched_bookings b on w.source = 'booking' and b.org_id = w.org_id and b.id::text = w.source_id
where w.state = 'blocked'
  or (w.state = 'pending' and (j.id is null or j.status not in ('queued','running')))
  or (w.state = 'pending' and t.status = 'void')
order by w.org_id, w.updated_at, w.source_id;
rollback;
