// Separate from pg-pool so hooks.server.ts never pulls a new export out of a module
// that many tests mock with a partial shape.
export const IDLE_TIMEOUT_S = 20;

/**
 * A promise that settles IDLE_TIMEOUT_S + 2 s after THIS call, or null when no
 * pool exists yet. Pass it to Vercel `waitUntil` after every request: a frozen
 * (suspended) isolate never runs postgres.js's idle timer, so its sockets kept
 * pooler client slots for minutes. 2026-11-03 and 2026-11-04: one
 * /scheduling/bookings visit (~750 parallel requests) left 200 slots held
 * ~5-11 min after the burst. `attachDatabasePool` does this for `pg`, not
 * postgres.js. The last request's hold covers the idle close. Each request
 * gets its own: Vercel counts waitUntil work against that request's 300 s
 * limit, and one hold re-armed by every request never settled under steady
 * traffic ("Task timed out after 300 seconds" on /ingest and /api/shell/counts).
 */
export function holdUntilPoolIdle(): Promise<void> | null {
  if (!globalThis.__minionHubPgPool && !globalThis.__minionHubPgRlsPool) return null;
  return new Promise((resolve) => setTimeout(resolve, (IDLE_TIMEOUT_S + 2) * 1000));
}
