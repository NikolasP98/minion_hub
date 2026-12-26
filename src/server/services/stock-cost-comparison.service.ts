import { sql } from 'drizzle-orm';
import { stockCostComparisonSeries, type StockCostMonthTotal } from './stock-cost-comparison.logic';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { type CoreTx, withOrgCoreTransaction } from '$server/db/with-org-core';

type StockCostComparisonBasis = Record<string, unknown> & {
  currentBins: {
    item_id: string;
    warehouse_id: string;
    qty: string;
    as_posted_unit_rate: string;
    restated_operational_unit_rate: string;
    as_posted_value: string;
    /** Ledger value the posted figure does not carry; shown apart, never added to it. */
    ledger_value_not_carried: string;
    restated_operational_value: string;
  }[];
};

/** Scope-limited, uncached comparison. Neither this query nor the API changes the default financial series. */
// TODO(handoff): qualify real Lima month-edge loss/gain/COGS and unchanged default Finance on PG17.6.
// See minion-meta proposals/2026-12-07-hub-audited-historical-stock-cost-restatement.md.
export function readStockCostComparison(ctx: CoreCtx, activationId: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(activationId))
    return Promise.resolve(null);
  const org = ctx.tenantId;
  return getOrgTransactionDb(ctx.db).transaction(async (rawTx) => {
    await rawTx.execute(sql`set transaction isolation level repeatable read read only`);
    return withOrgCoreTransaction(ctx, rawTx as unknown as CoreTx, async (tx) => {
      await tx.execute(sql`set local statement_timeout='5000ms'`);
      const [row] = await tx.execute<{
        comparison: StockCostComparisonBasis;
        month_totals: StockCostMonthTotal[];
      }>(sql`
        with a as (
          select id,accounting_timezone,checked_periods,activated_at from stk_cost_activations
          where org_id=${org} and id=${activationId}::uuid
        ), items as (
          select s.item_id from stk_cost_active_items s join a on a.id=s.activation_id where s.org_id=${org}
        ), movements as (
          select to_char(l.posted_at at time zone a.accounting_timezone,'YYYY-MM') as period,
            case when e.type='issue' then 'issue'
              when exists (select 1 from stk_counts k join stk_count_lines m
                on m.org_id=k.org_id and m.count_id=k.id and m.item_id=l.item_id and m.warehouse_id=l.warehouse_id
                where k.org_id=e.org_id and k.adjustment_entry_id=e.id and k.status='locked')
              then 'locked_stock_count' else 'other_stock_adjustment' end as kind,
            l.as_posted_value_delta, l.value_delta
          from stk_cost_ledger_v1 l join items using(item_id)
          join stk_entries e on e.id=l.entry_id and e.org_id=l.org_id cross join a
          where l.org_id=${org} and e.type in ('issue','adjustment')
            and to_char(l.posted_at at time zone a.accounting_timezone,'YYYY-MM')=any(a.checked_periods)
        ), month_totals as (
          select period,kind,sum(as_posted_value_delta)::text as posted_delta,
            sum(value_delta)::text as operational_delta
          from movements group by period,kind
        ), bins as (
          select b.item_id,b.warehouse_id,b.qty::text,
            trim_scale(b.valuation_rate)::text as as_posted_unit_rate,
            b.operational_rate::text as restated_operational_unit_rate,
            (b.qty*b.valuation_rate)::text as as_posted_value,
            b.ledger_value_not_carried::text as ledger_value_not_carried,
            (b.qty*b.operational_rate)::text as restated_operational_value
          from stk_cost_bins_report_v1 b join items using(item_id) where b.org_id=${org}
        ), diffs as (
          select o.kind,o.item_id,o.source_key,o.before_values as as_posted_at_activation,
            o.after_values as restated_operational_at_activation
          from stk_cost_value_overlays o join a on a.id=o.activation_id where o.org_id=${org}
        ), accruals as (
          select c.id,c.item_id,c.status,c.qty::text,c.realized_qty::text,
            c.as_posted_est_value::text,c.est_value::text as restated_operational_est_value,
            c.as_posted_realized_value::text,c.realized_value::text as restated_operational_realized_value
          from stk_cost_accruals_v1 c join diffs d on d.kind='accrual' and d.item_id=c.item_id and d.source_key=c.id::text
          where c.org_id=${org}
        ), lines as (
          select l.id,l.item_id,l.entry_id,l.qty::text,l.uom,l.as_posted_rate::text,
            l.rate::text as restated_operational_rate
          from stk_cost_lines_v1 l join diffs d on d.kind='line' and d.item_id=l.item_id and d.source_key=l.id::text
          where l.org_id=${org}
        )
        select jsonb_build_object(
          'state','activated','id',a.id,'activatedAt',a.activated_at,'timeZone',a.accounting_timezone,
          'checkedPeriods',to_jsonb(a.checked_periods),
          'defaultBasis','as_posted','comparisonBasis','restated_operational','scope','affected_stock_items_only',
          'asPostedBinBasis','quantity_times_posted_rate','adjustmentSign','positive_expense_negative_gain',
          'fiscalDocumentsRestated',false,'glRestated',false,
          'currentBins',coalesce((select jsonb_agg(to_jsonb(b) order by b.item_id,b.warehouse_id) from bins b),'[]'),
          'receiptAndCountLines',coalesce((select jsonb_agg(to_jsonb(l) order by l.id) from lines l),'[]'),
          'activationDifferences',coalesce((select jsonb_agg(to_jsonb(d) order by d.kind,d.source_key) from diffs d),'[]'),
          'costAccrualComparison',coalesce((select jsonb_agg(to_jsonb(c) order by c.id) from accruals c),'[]')
        ) as comparison,
        coalesce((select jsonb_agg(to_jsonb(m) order by m.period,m.kind) from month_totals m),'[]') as month_totals
        from a`);
      return row ? { ...row.comparison, ...stockCostComparisonSeries(row.month_totals) } : null;
    });
  });
}
