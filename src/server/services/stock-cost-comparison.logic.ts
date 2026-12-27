type AdjustmentKind = 'locked_stock_count' | 'other_stock_adjustment';

export type StockCostMonthTotal = {
  period: string;
  kind: 'issue' | AdjustmentKind;
  posted_delta: string;
  operational_delta: string;
};

// NUMERIC sums cross the JSON boundary as text. Flip the ledger sign for
// the expense view without imposing a binary64 or per-movement precision bound.
function signedExpense(delta: string) {
  if (typeof delta !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(delta))
    throw new Error('Unexpected stock comparison decimal');
  if (delta[0] === '-') return delta.slice(1);
  return /[1-9]/.test(delta) ? '-' + delta : delta;
}

/** Turn the SQL grouped movements into separate disclosures. */
export function stockCostComparisonSeries(totals: readonly StockCostMonthTotal[]) {
  const operationalCogs = [];
  const operationalStockAdjustments = [];
  for (const row of totals) {
    const posted = signedExpense(row.posted_delta);
    const restated = signedExpense(row.operational_delta);
    if (row.kind === 'issue') {
      operationalCogs.push({
        period: row.period,
        as_posted_cogs: posted,
        restated_operational_cogs: restated,
      });
    } else if (row.kind === 'locked_stock_count' || row.kind === 'other_stock_adjustment') {
      operationalStockAdjustments.push({
        period: row.period,
        adjustment_type: row.kind,
        as_posted_adjustment_expense: posted,
        restated_operational_adjustment_expense: restated,
      });
    } else {
      throw new Error('Unexpected stock comparison movement kind');
    }
  }
  return { operationalCogs, operationalStockAdjustments };
}
