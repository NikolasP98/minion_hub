import { loadEnv, type Plugin, type ResolvedConfig } from 'vite';
import { assertLocalDbTargetOrOptIn } from './db-target';

function guard(config: ResolvedConfig): void {
  if (process.env.STORYBOOK_TESTS === '1') return; // stories never run the app server
  const envDir = typeof config.envDir === 'string' ? config.envDir : config.root;
  // Same merge as SvelteKit's $env/dynamic/private: env files, then process.env wins.
  assertLocalDbTargetOrOptIn({ ...loadEnv(config.mode, envDir, ''), ...process.env });
}

/**
 * Item 185: a dev or preview server defaults to the local seeded DB and needs
 * HUB_DB_TARGET=prod for anything else. Server-start hooks only: svelte-check,
 * `svelte-kit sync`, the build and the Svelte preprocessor also resolve this
 * config, and none of them may be refused.
 */
export function hubDbTargetGuard(): Plugin {
  return {
    name: 'hub-db-target-guard',
    configureServer: (server) => guard(server.config),
    configurePreviewServer: (server) => guard(server.config),
  };
}
