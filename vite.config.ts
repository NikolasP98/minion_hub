import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { paraglide } from '@inlang/paraglide-sveltekit/vite';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { serializePluginBuildStart } from './scripts/config/serialize-plugin-build-start';
import { clientBuildBoundaryPlugin } from './scripts/qc/client-build-boundary-plugin.mjs';
import { assertLocalDbTargetOrOptIn } from './scripts/qa/db-target';

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'));

const paraglidePlugins = (
  paraglide({
    project: './project.inlang',
    outdir: './src/lib/paraglide',
  }) as Plugin[]
)
  .filter((plugin) => plugin.name !== '@inlang/paraglide-sveltekit/vite/register-preprocessor')
  .map((plugin) =>
    plugin.name === 'unplugin-paraglide' ? serializePluginBuildStart(plugin) : plugin,
  );

// @inlang/paraglide-js bundles posthog-node and creates a client at import time.
// On process exit, posthog-node's shutdown() rejects with a timeout error.
// Node 24 (Vercel build env) treats unhandled rejections as fatal (exit 1).
// This handler swallows only PostHog telemetry errors; all others still crash.
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  if (msg.includes('PostHog') || msg.includes('posthog')) return;
  console.error('Unhandled rejection:', reason);
  process.exit(1);
});

export default defineConfig({
  // Capture/audit servers can opt into an isolated optimizer cache while a
  // developer-owned Vite process is already running from this checkout.
  cacheDir: process.env.VITE_CACHE_DIR || 'node_modules/.vite',
  // Allow Tailscale `.ts.net` hostnames only when explicitly opted in
  // (VITE_TS_DEV=1) — a no-op for normal localhost dev servers.
  server: {
    // Don't watch build output or sibling worktrees. `.vercel/` (adapter-vercel
    // output, gitignored) can leak ~40MB/s through malformed `*.func` symlinks.
    // `.worktrees/` contains complete SvelteKit checkouts whose generated output
    // otherwise consumes the host's watcher limit and triggers unrelated HMR and
    // optimizer churn in this checkout.
    watch: { ignored: ['**/.vercel/**', '**/.worktrees/**'] },
    ...(process.env.VITE_TS_DEV ? { allowedHosts: ['.ts.net'] } : {}),
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __MINION_NOTIFICATION_QUALIFICATION__: JSON.stringify(
      process.env.MINION_NOTIFICATION_QUALIFICATION_BUILD === '1',
    ),
    __MINION_NOTIFICATION_BUILD_SHA__: JSON.stringify(
      process.env.NOTIFICATION_BUILD_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? '',
    ),
    __MINION_NOTIFICATION_QUALIFICATION_SHA__: JSON.stringify(
      process.env.MINION_NOTIFICATION_QUALIFICATION_BUILD === '1'
        ? createHash('sha256')
            .update(
              readFileSync(
                './src/server/services/notifications/scheduler/qualification-projector.ts',
              ),
            )
            .digest('hex')
        : '',
    ),
  },
  plugins: [
    {
      // Dev and preview servers default to the local seeded DB (item 185);
      // production needs HUB_DB_TARGET=prod. Same merge as $env/dynamic/private.
      name: 'hub-db-target-guard',
      apply: 'serve',
      configResolved(config) {
        if (process.env.STORYBOOK_TESTS === '1') return; // stories never run the app server
        const envDir = typeof config.envDir === 'string' ? config.envDir : config.root;
        assertLocalDbTargetOrOptIn({ ...loadEnv(config.mode, envDir, ''), ...process.env });
      },
    },
    clientBuildBoundaryPlugin(),
    // vite-plugin-svelte 7 removed the `plugin.api.sveltePreprocess` auto-collection
    // hook, so paraglide's `register-preprocessor` plugin is now dead weight in the
    // vite pipeline and only emits a (now-stale) "preprocessor not added" warning.
    // Drop it here; the preprocessor is registered manually in svelte.config.js.
    paraglidePlugins,
    tailwindcss(),
    sveltekit(),
  ],
  resolve: {
    // bun installs nested duplicate copies of the prosemirror packages (same
    // version, separate instances), which breaks ProseMirror's instanceof
    // identity checks — splitBlock/Enter throw "Can not convert <> to a
    // Fragment (multiple versions of prosemirror-model)" in the note editor.
    // Force a single module instance for every prosemirror package.
    dedupe: [
      'prosemirror-model',
      'prosemirror-state',
      'prosemirror-transform',
      'prosemirror-view',
      'prosemirror-commands',
      'prosemirror-keymap',
      'prosemirror-schema-list',
      'prosemirror-inputrules',
      'prosemirror-gapcursor',
      'prosemirror-dropcursor',
      'prosemirror-history',
      'prosemirror-markdown',
      'prosemirror-tables',
      'prosemirror-changeset',
    ],
  },
  optimizeDeps: {
    include: [
      // This lazy dev-only import must be prebundled: discovering it during
      // the first route load can reload the page and erase session-only state.
      '@tanstack/svelte-query-devtools',
      '@zag-js/popover',
      '@zag-js/combobox',
      '@zag-js/slider',
      '@inlang/paraglide-sveltekit/internal',
      // ~1500 individual .svelte icon modules; without prebundling the dev
      // server transforms each one on demand, which dominates dev nav latency.
      'lucide-svelte',
    ],
    exclude: ['@dimforge/rapier2d-compat'],
  },
  ssr: {
    noExternal: [
      '@zag-js/popover',
      '@zag-js/combobox',
      '@zag-js/slider',
      '@zag-js/svelte',
      '@minion-stack/ui',
    ],
  },
});
