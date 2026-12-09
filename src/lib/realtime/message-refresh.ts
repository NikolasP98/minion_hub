import { subscribeMessageCommitted, type MessageCommittedEvent } from './org-events';

const BURST_MS = 100;

/**
 * Keeps one visible surface fresh. A commit is a hint, never data. Refresh from
 * the surface's authorized read, including after a join (Broadcast has no replay).
 */
export function watchMessageChanges({
  orgId,
  fallbackMs,
  refresh,
  matches,
}: {
  orgId: string;
  fallbackMs: number;
  refresh: () => Promise<unknown>;
  /** Optional routing filter only. An unfiltered watcher never inspects IDs. */
  matches?: (event: MessageCommittedEvent) => boolean;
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
    } catch {
      // Keep the last good snapshot. The next signal or catch-up retries.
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
  const unsubscribe = subscribeMessageCommitted(
    orgId,
    (event) => {
      if (!matches || matches(event)) schedule();
    },
    (status) => {
      const subscribed = status === 'SUBSCRIBED';
      if (subscribed !== live) {
        live = subscribed;
        setFallbackMs(fallbackMs);
      }
      if (subscribed) schedule();
    },
  );
  schedule();

  return {
    setFallbackMs,
    stop() {
      stopped = true;
      clearTimeout(burst);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', schedule);
      unsubscribe();
    },
  };
}
