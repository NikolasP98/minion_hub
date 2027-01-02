import { vi } from 'vitest';

// Existing service unit fixtures model their own SQL/result sequences, not
// queue ownership or RLS. The real atomic admission, role restoration and
// recovery boundaries are exercised in stock-work-recovery.sql.integration.test.ts.
vi.mock('$server/services/stock-work-intents.service', () => ({
  admitStockWorkInTx: async () => 'fixture-stock-job',
  settleStockWorkInTx: async () => undefined,
  saleStockIsBackInTx: async () => true,
  closeVoidedSaleStockWorkInTx: async () => undefined,
  pendingBookingStockBasisInTx: async () => null,
  readBookingStockWorkInTx: async () => null,
  stockWorkEnabledInTx: async () => true,
  stockWorkSwitchOnTx: async () => true,
  hasRecordedSaleStockWorkTx: async () => true,
}));
