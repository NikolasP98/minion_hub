import { configDefaults, defineConfig } from 'vitest/config';
import base from './vitest.config';
import { nativePostgresFiles } from './scripts/qc/native-postgres-manifest';

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: nativePostgresFiles('clinic-postgres'),
    exclude: [...configDefaults.exclude],
    fileParallelism: false,
    maxWorkers: 1,
    passWithNoTests: false,
  },
});
