import { subscribeMessageCommitted } from './org-events';

const BURST_MS = 100;

/**
 * Keeps one visible surface fresh. A commit is a hint, never data. Refresh from
 * the surface's authorized read, including after a join (Broadcast has no replay).
 */
export function watchMessageChanges({
  orgId,
  profileId,
  fallbackMs,
  refresh,
  onStatus,
  onRefreshError,
}: {
  orgId: string;
  profileId?: string;
  fallbackMs: number;
  refresh: () => Promise<unknown>;
  /** Called whenever the subscription goes live or stops being live (spec 168 FR-08). */
  onStatus?: (live: boolean) => void;
  /** Called when a refresh throws; the surface keeps its last good snapshot. */
  onRefreshError?: (err: unknown) => void;
}) {
  let stopped = false;
  let live = false;
  let running = false;
  let queued = false;
  let burst: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;

  function schedule() {
    if (stopped || document.hidden) return;
    queued = true;
    if (running || burst !== undefined) return;
    burst = setTimeout(() => void flush(), BURST_MS);
  }

  async function flush() {
    burst = undefined;
    queued = false;
    if (stopped || document.hidden) return;
    running = true;
    try {
      await refresh();
    } catch (err) {
      // Keep the last good snapshot. The next signal or catch-up retries.
      onRefreshError?.(err);
    } finally {
      running = false;
      if (queued) schedule();
    }
  }

  function setFallbackMs(ms: number) {
    fallbackMs = ms;
    clearInterval(poll);
    poll = stopped || live ? undefined : setInterval(schedule, fallbackMs);
  }

  document.addEventListener('visibilitychange', schedule);
  setFallbackMs(fallbackMs);
  const unsubscribe = profileId
    ? subscribeMessageCommitted(orgId, profileId, schedule, (status) => {
        const subscribed = status === 'SUBSCRIBED';
        if (subscribed !== live) {
          live = subscribed;
          setFallbackMs(fallbackMs);
          onStatus?.(live);
        }
        if (subscribed) schedule();
      })
    : undefined;
  schedule();

  return {
    setFallbackMs,
    stop() {
      stopped = true;
      clearTimeout(burst);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', schedule);
      unsubscribe?.();
    },
  };
}
