import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

const hub = path.resolve(import.meta.dirname, '../../../..');
const here = import.meta.dirname;
const stubs = path.join(hub, 'src/server/test-utils/env-stubs');

/** Static UI fixture. Actual Hub widgets and tokens, no Hub server, auth, database or APIs. */
export default defineConfig({
  root: here,
  base: './',
  plugins: [tailwindcss(), svelte({ compilerOptions: { hmr: false } })],
  resolve: {
    alias: [
      { find: '$app/navigation', replacement: path.join(stubs, 'app-navigation.ts') },
      { find: '$app/state', replacement: path.join(stubs, 'app-state.ts') },
      { find: '$app/environment', replacement: path.join(here, 'app-environment.ts') },
      { find: '$app/paths', replacement: path.join(stubs, 'app-paths.ts') },
      { find: '$env/dynamic/public', replacement: path.join(stubs, 'dynamic-public.ts') },
      { find: '$env/static/public', replacement: path.join(stubs, 'static-public.ts') },
      { find: /^\$lib/, replacement: path.join(hub, 'src/lib') },
    ],
  },
  build: { outDir: process.env.SPEC149_FIXTURE_OUT ?? path.join(here, 'dist'), emptyOutDir: true },
});
