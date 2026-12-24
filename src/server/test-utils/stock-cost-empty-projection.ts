/** Compatibility for partial pre-activation schema fixtures only.
 * Native activation tests run the complete migration with an actual overlay.
 */
export const emptyStockCostProjectionSql = `
  CREATE TABLE stk_cost_active_items (org_id text, item_id uuid);
  CREATE VIEW stk_cost_ledger_v1 AS SELECT *, false AS cost_managed FROM stk_ledger;
  CREATE VIEW stk_cost_bins_report_v1 AS
    SELECT *, qty * valuation_rate AS as_posted_value FROM stk_bins;
`;
