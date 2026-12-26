import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = fileURLToPath(new URL('./', import.meta.url));
const stubs = resolve(root, 'src/server/test-utils/env-stubs');
const out = resolve(root, '.qa/clinic-reception-browser');

await build({
  configFile: false,
  root,
  envDir: false,
  plugins: [tailwindcss(), svelte({ configFile: false })],
  define: { __APP_VERSION__: JSON.stringify('clinic-reception-fixture') },
  resolve: {
    alias: [
      {
        find: /^\$lib\/paraglide\/messages$/,
        replacement: resolve(root, 'src/lib/paraglide/messages/en.js'),
      },
      { find: '$app/forms', replacement: resolve(fixture, 'forms.ts') },
      { find: '$app/state', replacement: resolve(stubs, 'app-state.ts') },
      { find: '$app/navigation', replacement: resolve(stubs, 'app-navigation.ts') },
      { find: '$app/environment', replacement: resolve(stubs, 'app-environment.ts') },
      { find: '$env/dynamic/private', replacement: resolve(stubs, 'dynamic-private.ts') },
      { find: '$env/dynamic/public', replacement: resolve(stubs, 'dynamic-public.ts') },
      { find: '$env/static/public', replacement: resolve(stubs, 'static-public.ts') },
      { find: '$lib', replacement: resolve(root, 'src/lib') },
    ],
    dedupe: ['svelte'],
  },
  build: {
    outDir: out,
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(fixture, 'main.js'),
      output: { entryFileNames: 'entry.js', assetFileNames: '[name][extname]' },
    },
  },
});

const css = readdirSync(out)
  .filter((path) => path.endsWith('.css'))
  .map((path) => `<link rel="stylesheet" href="/${path}">`)
  .join('');
writeFileSync(
  resolve(out, 'index.html'),
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${css}<title>Reception fixture</title></head><body><div id="fixture"></div><script type="module" src="/entry.js"></script></body></html>`,
);
