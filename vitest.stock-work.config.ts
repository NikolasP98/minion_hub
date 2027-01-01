import { defineConfig } from 'vitest/config';
import base from './vitest.config';

if (!process.env.BOOKING_COMPLETION_PG_SOCKET_DIR && process.env.MINION_QC_DISPOSABLE !== '1')
  throw new Error('Stock recovery qualification requires an explicitly owned disposable fixture');

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: process.env.MINION_QC_STOCK_CHILD_DATABASE
      ? ['src/server/services/stock-work-recovery.sql.integration.test.ts']
      : [
          'src/server/services/stock-work-recovery.sql.integration.test.ts',
          'src/server/services/booking-completion.sql.integration.test.ts',
        ],
    exclude: [],
    maxWorkers: 1,
    fileParallelism: false,
    passWithNoTests: false,
    testTimeout: 30_000,
    hookTimeout: 240_000,
  },
});
