// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sub = vi.hoisted(() => ({
  status: null as ((status: string) => void) | null,
  hint: null as (() => void) | null,
  unsubscribe: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock('./org-events', () => ({
  subscribeMessageCommitted: sub.subscribe,
}));

import { watchMessageChanges } from './message-refresh';

beforeEach(() => {
  vi.useFakeTimers();
  sub.subscribe.mockReset().mockImplementation((_org, _profile, hint, status) => {
    sub.hint = hint;
    sub.status = status;
    return sub.unsubscribe;
  });
});
afterEach(() => vi.useRealTimers());

describe('watchMessageChanges status and error callbacks (spec 168 FR-08)', () => {
  it('reports live, then not live when the subscription drops (T-L1, T-L2)', async () => {
    const onStatus = vi.fn();
    const refresh = vi.fn(async () => undefined);
    const w = watchMessageChanges({
      orgId: 'org-1',
      profileId: 'p-1',
      fallbackMs: 15000,
      refresh,
      onStatus,
    });
    sub.status!('SUBSCRIBED');
    expect(onStatus).toHaveBeenLastCalledWith(true);
    sub.status!('SUBSCRIBED'); // no change, no call
    expect(onStatus).toHaveBeenCalledTimes(1);
    sub.status!('CHANNEL_ERROR');
    expect(onStatus).toHaveBeenLastCalledWith(false);
    expect(onStatus).toHaveBeenCalledTimes(2);
    // Not live again: the 15 s fallback poll resumes.
    await vi.advanceTimersByTimeAsync(200);
    refresh.mockClear();
    await vi.advanceTimersByTimeAsync(15100);
    expect(refresh).toHaveBeenCalledTimes(1);
    w.stop();
    expect(sub.unsubscribe).toHaveBeenCalled();
  });

  it('without a profile there is no subscription and the list polls every 15 s (T-L3)', async () => {
    const onStatus = vi.fn();
    const refresh = vi.fn(async () => undefined);
    const w = watchMessageChanges({ orgId: 'org-1', fallbackMs: 15000, refresh, onStatus });
    expect(sub.subscribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_200);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(onStatus).not.toHaveBeenCalled();
    w.stop();
  });

  it('a refresh error is reported and the next hint refreshes again (T-L5)', async () => {
    const onRefreshError = vi.fn();
    const boom = new Error('network');
    const refresh = vi.fn().mockRejectedValueOnce(boom).mockResolvedValue(undefined);
    const w = watchMessageChanges({
      orgId: 'org-1',
      profileId: 'p-1',
      fallbackMs: 15000,
      refresh,
      onRefreshError,
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(onRefreshError).toHaveBeenCalledWith(boom);
    sub.hint!();
    await vi.advanceTimersByTimeAsync(200);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onRefreshError).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('existing callers that pass neither callback behave as before', async () => {
    const refresh = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue(undefined);
    const w = watchMessageChanges({ orgId: 'org-1', profileId: 'p-1', fallbackMs: 15000, refresh });
    await vi.advanceTimersByTimeAsync(200);
    sub.status!('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(200);
    expect(refresh).toHaveBeenCalledTimes(2);
    w.stop();
  });
});
