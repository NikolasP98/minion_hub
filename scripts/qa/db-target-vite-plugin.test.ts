import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, resolveConfig, type PreviewServer } from 'vite';
import { hubDbTargetGuard } from './db-target-vite-plugin';

// A production-shaped backend that resolves nowhere (no connection is ever made).
const REMOTE = { PUBLIC_SUPABASE_URL: 'https://ref.example.invalid' };
const LOCAL = { PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54421' };

describe('hub-db-target-guard vite plugin (item 185)', () => {
  let envDir: string;
  const saved = { ...process.env };

  beforeEach(() => {
    envDir = mkdtempSync(join(tmpdir(), 'db-target-env-')); // no env files: process.env decides
  });
  afterEach(() => {
    for (const key of ['PUBLIC_SUPABASE_URL', 'HUB_DB_TARGET']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(envDir, { recursive: true, force: true });
  });

  it('loading the real vite.config.ts for serve or build does not throw on a remote env', async () => {
    Object.assign(process.env, REMOTE);
    // svelte-check, svelte-kit sync and the Svelte preprocessor resolve the config this way.
    for (const command of ['serve', 'build'] as const) {
      await expect(
        resolveConfig(
          { configFile: resolve('vite.config.ts'), envDir, logLevel: 'silent' },
          command,
        ),
      ).resolves.toBeTruthy();
    }
  }, 120_000);

  it('a dev server refuses a remote env and starts on a local one', async () => {
    const inline = {
      configFile: false as const,
      envDir,
      logLevel: 'silent' as const,
      appType: 'custom' as const,
      server: { middlewareMode: true, watch: null, ws: false as const },
      plugins: [hubDbTargetGuard()],
    };
    Object.assign(process.env, REMOTE);
    await expect(createServer(inline)).rejects.toThrow(/Refusing to start/);

    Object.assign(process.env, LOCAL);
    const server = await createServer(inline);
    await server.close();
  }, 60_000);

  it('a preview server refuses a remote env unless HUB_DB_TARGET=prod', async () => {
    Object.assign(process.env, REMOTE);
    const config = await resolveConfig({ configFile: false, envDir, logLevel: 'silent' }, 'serve');
    const hook = hubDbTargetGuard().configurePreviewServer as (server: PreviewServer) => void;
    expect(() => hook({ config } as PreviewServer)).toThrow(/Refusing to start/);

    process.env.HUB_DB_TARGET = 'prod';
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect(() => hook({ config } as PreviewServer)).not.toThrow();
    } finally {
      console.warn = warn;
    }
  });
});
