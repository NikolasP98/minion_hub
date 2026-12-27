import { describe, expect, it } from 'vitest';
import { stockCostComparisonSeries, type StockCostMonthTotal } from './stock-cost-comparison.logic';

describe('historical stock comparison payload', () => {
  const issue = {
    period: '2026-11',
    kind: 'issue',
    posted_delta: '-20',
    operational_delta: '-40',
  } satisfies StockCostMonthTotal;

  it('separates a signed manual loss and a locked gain from COGS', () => {
    const manual = {
      period: '2026-11',
      kind: 'other_stock_adjustment',
      posted_delta: '-10',
      operational_delta: '-20',
    } satisfies StockCostMonthTotal;
    const gain = {
      period: '2026-12',
      kind: 'locked_stock_count',
      posted_delta: '20',
      operational_delta: '40',
    } satisfies StockCostMonthTotal;
    const report = stockCostComparisonSeries([issue, manual, gain]);
    expect(report).toEqual({
      operationalCogs: [
        { period: '2026-11', as_posted_cogs: '20', restated_operational_cogs: '40' },
      ],
      operationalStockAdjustments: [
        {
          period: '2026-11',
          adjustment_type: 'other_stock_adjustment',
          as_posted_adjustment_expense: '10',
          restated_operational_adjustment_expense: '20',
        },
        {
          period: '2026-12',
          adjustment_type: 'locked_stock_count',
          as_posted_adjustment_expense: '-20',
          restated_operational_adjustment_expense: '-40',
        },
      ],
    });
    expect(report.operationalCogs).toEqual(stockCostComparisonSeries([issue]).operationalCogs);
  });

  it('round-trips exact decimal text beyond binary64 and rejects a numeric input', () => {
    const amount = '9007199254740993.123456789012345678901234567890123456789';
    const report = stockCostComparisonSeries([{ ...issue, posted_delta: '-' + amount }]);
    expect(JSON.parse(JSON.stringify(report)).operationalCogs[0].as_posted_cogs).toBe(amount);
    const numeric = JSON.parse(
      '{"period":"2026-11","kind":"issue","posted_delta":' + amount + ',"operational_delta":"0"}',
    );
    expect(() => stockCostComparisonSeries([numeric])).toThrow(
      'Unexpected stock comparison decimal',
    );
  });
});
