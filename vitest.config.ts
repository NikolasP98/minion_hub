import { configDefaults, defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import path from 'node:path';
import { NATIVE_POSTGRES_EXCLUDES } from './scripts/qc/native-postgres-manifest';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
const dirname =
  typeof __dirname !== 'undefined' ? __dirname : path.dirname(fileURLToPath(import.meta.url));

// More info at: https://storybook.js.org/docs/next/writing-tests/integrations/vitest-addon
const sqlLane = Object.keys(process.env).some((key) => /^REQUIRE_[A-Z_]+_POSTGRES$/.test(key));
// The ordinary unit config. It stays a flat `test` block (not a `projects` entry) unless
// STORYBOOK_TESTS is set: the CI Postgres lanes spread `base.test` and override `include`,
// which a `projects` entry would silently ignore (every lane would run the whole suite).
const unitTest = {
  include: [
    'src/**/*.test.ts',
    'scripts/**/*.test.ts',
    'tests/dependencies/**/*.test.ts',
    'tests/e2e/ui-audit/**/*.test.ts',
  ],
  // SQL fixtures belong to the explicit marked-runtime qualification lane: the CI
  // Postgres jobs opt in by setting a REQUIRE_*_POSTGRES marker; an ordinary run
  // (including a full local run with .env present) never discovers them.
  exclude: sqlLane
    ? configDefaults.exclude
    : [...configDefaults.exclude, ...NATIVE_POSTGRES_EXCLUDES],
  setupFiles: ['src/server/test-utils/setup.ts'],
  // Default hookTimeout (10s) is too tight for the ~12 files that spin up a
  // real PGlite (WASM Postgres) instance in beforeAll/beforeEach: startup is
  // CPU-bound, and under CI's parallel worker load it routinely exceeds 10s
  // even though the same hook finishes in ~1-2s run in isolation. This was
  // the actual cause behind `--retry=2` in the CI "Unit tests" step failing
  // to fully absorb load-induced flakes (e.g. scheduling-bookings-atomic.test.ts
  // and attachments.service.test.ts beforeAll/beforeEach hook timeouts,
  // reproduced locally by running the full suite back-to-back under load).
  hookTimeout: 30_000,
  alias: {
    $lib: path.resolve('src/lib'),
    $server: path.resolve('src/server'),
    // SvelteKit virtual $env modules don't resolve under vitest (no sveltekit
    // plugin). Alias them to stubs so any transitive import works; tests that
    // need specific values still override via vi.mock('$env/...').
    '$env/dynamic/private': path.resolve('src/server/test-utils/env-stubs/dynamic-private.ts'),
    '$env/dynamic/public': path.resolve('src/server/test-utils/env-stubs/dynamic-public.ts'),
    '$env/static/public': path.resolve('src/server/test-utils/env-stubs/static-public.ts'),
    // Same story for `$app/environment` (tanstack query client reads `browser`).
    '$app/environment': path.resolve('src/server/test-utils/env-stubs/app-environment.ts'),
    '$app/state': path.resolve('src/server/test-utils/env-stubs/app-state.ts'),
    '$app/stores': path.resolve('src/server/test-utils/env-stubs/app-stores.ts'),
    '$app/paths': path.resolve('src/server/test-utils/env-stubs/app-paths.ts'),
    // `$lib/navigation` (locale-aware `goto`) and `$lib/records/peek.svelte`
    // (record open-mode shallow routing) transitively import this.
    '$app/navigation': path.resolve('src/server/test-utils/env-stubs/app-navigation.ts'),
    // Actual public-page renders use enhance; submission belongs to the SvelteKit QA lane.
    '$app/forms': path.resolve('src/server/test-utils/env-stubs/app-forms.ts'),
  },
};

// Story tests run in a real browser (Playwright Chromium). Opt-in via `bun run test:storybook`.
// A function so `storybookTest()` (which scans `.storybook` and logs) only runs under STORYBOOK_TESTS.
const storybookProject = () => ({
  extends: true,
  plugins: [
    // The same CSS producer as the app and the built Storybook: without it `@theme` is never
    // processed, the page stays white and every contrast measurement is against the wrong
    // background (meta proposals/2026-11-23-storybook-vitest-css-producer-parity.md).
    tailwindcss(),
    // The plugin will run tests for the stories defined in your Storybook config
    // See options at: https://storybook.js.org/docs/next/writing-tests/integrations/vitest-addon#storybooktest
    storybookTest({
      configDir: path.join(dirname, '.storybook'),
    }),
  ],
  // Build-time defines from vite.config.ts that components read at module load.
  define: {
    __APP_VERSION__: JSON.stringify('storybook'),
  },
  // Prebundled up front: found mid-run, Vite re-optimizes and reloads the browser page, the
  // story files then fail to import and the runner has twice hung on that reload in CI.
  optimizeDeps: { include: ['@zag-js/steps', '@inlang/paraglide-sveltekit/internal'] },
  test: {
    name: 'storybook',
    // The Storybook dev server gets $lib/$server from the SvelteKit plugin; this
    // project only runs the plain Svelte plugin, so alias them here too.
    alias: {
      $lib: path.resolve('src/lib'),
      $server: path.resolve('src/server'),
      '$app/environment': path.resolve('.storybook/app-environment.ts'),
      '$env/dynamic/public': path.resolve('.storybook/env-shim.ts'),
      '$env/static/public': path.resolve('.storybook/env-shim.ts'),
    },
    browser: {
      enabled: true,
      headless: true,
      // Reduced motion zeroes every transition (app.css), so the per-story axe pass
      // (spec 137) never measures a half-faded element: counts must be repeatable.
      provider: playwright({ contextOptions: { reducedMotion: 'reduce' } }),
      instances: [
        {
          browser: 'chromium',
        },
      ],
    },
  },
});

export default defineConfig({
  plugins: [
    svelte({
      compilerOptions: {
        hmr: false,
      },
    }),
  ],
  resolve: {
    // Vitest-only: the DataTable DOM-mount specs need Svelte's root export to
    // resolve to its client entry (`browser`), and the gate keeps `browser` out
    // of any non-Vitest load of this file. Keep Node's condition: `browser`
    // alone makes Vite 8's Rolldown optimizer treat its own node:module import
    // as a browser dependency under Bun. `undefined` leaves Vite's defaults.
    conditions: process.env.VITEST
      ? ['node', 'module', 'browser', 'development|production']
      : undefined,
  },
  test: process.env.STORYBOOK_TESTS
    ? { projects: [{ extends: true, test: { name: 'unit', ...unitTest } }, storybookProject()] }
    : unitTest,
});
