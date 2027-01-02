import { configDefaults, defineConfig } from 'vitest/config';
import base from './vitest.config';
import { validateMarkedLoopbackPostgres } from './scripts/qc/loopback-postgres';

validateMarkedLoopbackPostgres(
  process.env.ITEM96_TEST_DB_URL,
  process.env.REQUIRE_CUSTOM_PAGES_POSTGRES,
  'REQUIRE_CUSTOM_PAGES_POSTGRES',
);

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['tests/native/custom-pages.suite.ts'],
    exclude: [...configDefaults.exclude],
    maxWorkers: 1,
    retry: 0,
    passWithNoTests: false,
    testTimeout: 20_000,
  },
});
