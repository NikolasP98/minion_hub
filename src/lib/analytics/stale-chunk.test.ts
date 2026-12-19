import { describe, expect, it } from 'vitest';
import {
  isStaleChunkError,
  shouldReloadForStaleChunk,
  type ReloadGuardStorage,
} from './stale-chunk';

function memoryStorage(): ReloadGuardStorage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  };
}

describe('isStaleChunkError', () => {
  it('matches the known stale-chunk error shapes', () => {
    expect(isStaleChunkError('error loading dynamically imported module: /chunk.js')).toBe(true);
    expect(isStaleChunkError('Failed to fetch dynamically imported module')).toBe(true);
    expect(isStaleChunkError('Importing a module script failed')).toBe(true);
    expect(isStaleChunkError('Loading chunk 42 failed')).toBe(true);
    expect(isStaleChunkError('Loading CSS chunk 3 failed')).toBe(true);
    expect(isStaleChunkError('Unable to preload CSS for /_app/immutable/assets/0.old.css')).toBe(
      true,
    );
  });

  it('does not match an unrelated error or non-string input', () => {
    expect(isStaleChunkError('TypeError: cannot read properties of undefined')).toBe(false);
    expect(isStaleChunkError('Unable to preload CSS for /custom.css')).toBe(false);
    expect(isStaleChunkError(null)).toBe(false);
    expect(isStaleChunkError(undefined)).toBe(false);
  });
});

describe('shouldReloadForStaleChunk', () => {
  it('reloads only once for a given build, using the same storage after reload', () => {
    const storage = memoryStorage();
    expect(shouldReloadForStaleChunk('build-a', storage)).toBe(true);
    expect(shouldReloadForStaleChunk('build-a', storage)).toBe(false);
  });

  it('allows recovery on a new build without resetting an older build guard', () => {
    const storage = memoryStorage();
    expect(shouldReloadForStaleChunk('build-a', storage)).toBe(true);
    expect(shouldReloadForStaleChunk('build-b', storage)).toBe(true);
    expect(shouldReloadForStaleChunk('build-a', storage)).toBe(false);
    expect(shouldReloadForStaleChunk('build-b', storage)).toBe(false);
  });

  it('does not reload when storage access throws', () => {
    const hostile: ReloadGuardStorage = {
      getItem: () => {
        throw new Error('private-storage-sentinel');
      },
      setItem: () => {
        throw new Error('private-storage-sentinel');
      },
    };
    expect(shouldReloadForStaleChunk('build-a', hostile)).toBe(false);
  });
});
