import { resolve } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwind from '@tailwindcss/vite';
import { defineConfig } from 'vite';

// This fixture never starts SvelteKit, reads env files, or contacts a database.
const stub = (file: string) => resolve('src/server/test-utils/env-stubs', file + '.ts');
export default defineConfig({
  envDir: false,
  plugins: [tailwind(), svelte({ compilerOptions: { hmr: false } })],
  server: { host: '127.0.0.1', port: 47696, strictPort: true, hmr: false },
  define: { __APP_VERSION__: JSON.stringify('custom-page-fixture') },
  resolve: {
    alias: {
      $lib: resolve('src/lib'),
      '$app/environment': resolve('.storybook/app-environment.ts'),
      '$app/state': stub('app-state'),
      '$app/navigation': stub('app-navigation'),
      '$app/paths': stub('app-paths'),
      '$app/stores': stub('app-stores'),
      '$env/dynamic/public': resolve('.storybook/env-shim.ts'),
      '$env/static/public': resolve('.storybook/env-shim.ts'),
    },
  },
});
