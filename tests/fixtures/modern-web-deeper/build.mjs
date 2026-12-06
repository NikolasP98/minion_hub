import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const hub = process.cwd();
const root = path.resolve('tests/fixtures/modern-web-deeper');
const out = process.env.MODERN_WEB_OUT ?? '/tmp/minion-modern-web-deeper';
const stubs = hub + '/tests/fixtures/mobile-composition/stubs/';
const sourceFiles = [
  'src/lib/hotkeys/index.ts',
  ...[
    'my-agent/ChatInput',
    'ai/AiPromptInput',
    'ai/AiSources',
    'ai/AiToolCall',
    'ai/AiSteps',
    'layout/FloatingAssistant',
  ].map((p) => `src/lib/components/${p}.svelte`),
  'src/lib/components/layout/floating-assistant-modal.ts',
  ...[
    'builder/DryRunPanel',
    'crm/CrmHygiene',
    'crm/ContactChat',
    'workshop/PinboardOverlay',
    'workshop/_workshop-canvas/TaskPromptDialog',
    'agents/_agent-prompt-simulator/PipelineSidebar',
    'ui/foundations/Dialog',
    'ui/foundations/Sheet',
    'ui/foundations/AppViewport',
  ].map((p) => `src/lib/components/${p}.svelte`),
  'src/lib/chat/ChatBlocks.svelte',
  'src/app.css',
  ...(fs.existsSync('src/lib/hotkeys/composition.ts') ? ['src/lib/hotkeys/composition.ts'] : []),
];
const source = {
  gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  sourceDiff: execFileSync('git', ['diff', '--', ...sourceFiles], { encoding: 'utf8' }),
  files: Object.fromEntries(
    sourceFiles.map((file) => [
      file,
      createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    ]),
  ),
  fixtureFiles: Object.fromEntries(
    fs
      .readdirSync(root)
      .filter((file) => /\.(svelte|ts|mjs)$/.test(file))
      .map((file) => [
        file,
        createHash('sha256')
          .update(fs.readFileSync(path.join(root, file)))
          .digest('hex'),
      ]),
  ),
};
await build({
  configFile: false,
  envDir: false,
  root: hub,
  plugins: [tailwindcss(), svelte({ configFile: false })],
  define: { __APP_VERSION__: '"modern-web-audit-fixture"' },
  resolve: {
    alias: {
      '$lib/state/features/voice-call.svelte':
        hub + '/tests/fixtures/modern-web-five/voice-call.svelte.ts',
      '$app/navigation': stubs + 'app-navigation.js',
      '$app/state': stubs + 'app-state.js',
      '$app/stores': stubs + 'app-stores.js',
      '$app/environment': stubs + 'app-environment.js',
      '$env/dynamic/public': stubs + 'env-public.js',
      '$env/static/public': stubs + 'env-public.js',
      $lib: hub + '/src/lib',
    },
    dedupe: ['svelte'],
  },
  build: {
    outDir: out,
    emptyOutDir: true,
    minify: false,
    rollupOptions: {
      input: root + '/main.ts',
      output: { entryFileNames: 'main.js', assetFileNames: '[name][extname]' },
    },
  },
});
fs.cpSync(hub + '/static/fonts', out + '/fonts', { recursive: true });
const css = fs
  .readdirSync(out)
  .filter((p) => p.endsWith('.css'))
  .map((p) => `<link rel="stylesheet" href="/${p}">`)
  .join('');
fs.writeFileSync(
  out + '/index.html',
  `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta charset="utf-8"><title>Hub synthetic component audit</title>${css}</head><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>`,
);
fs.writeFileSync(path.join(out, 'fixture-source.json'), JSON.stringify(source, null, 2) + '\n');
