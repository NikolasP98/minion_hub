/**
 * A deploy that rotates the `_app/immutable` chunk hashes while a tab is open
 * strands that tab: its next lazy `import()` 404s before SvelteKit's own
 * `updated.current` full-reload guard (`src/routes/+layout.svelte`) ever gets
 * a chance to run. Recover once per build in a tab, even if the same broken
 * build takes a long time to fail again. Without persistent per-tab storage,
 * leave recovery to the user.
 */
const STALE_CHUNK_RE =
  /dynamically imported module|Importing a module script failed|Loading chunk .* failed|Loading CSS chunk|^Unable to preload CSS for .*\/_app\/immutable\//i;

export function isStaleChunkError(message: string | null | undefined): boolean {
  return typeof message === 'string' && STALE_CHUNK_RE.test(message);
}

/** A narrow Storage-shaped interface so this is testable without `sessionStorage`. */
export interface ReloadGuardStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function shouldReloadForStaleChunk(version: string, storage: ReloadGuardStorage): boolean {
  const key = `hub:chunk-reload:${version}`;
  try {
    if (storage.getItem(key) !== null) return false;
    storage.setItem(key, '1');
    return true;
  } catch {
    return false;
  }
}
