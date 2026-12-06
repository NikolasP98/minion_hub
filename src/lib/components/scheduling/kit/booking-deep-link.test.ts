// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BookingDeepLinkHarness from './__fixtures__/BookingDeepLinkHarness.svelte';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount(query: string) {
  vi.useFakeTimers();
  const params = new URLSearchParams(query);
  // The reader rebuilds the query from the live address when it drops `booking=`.
  history.replaceState({}, '', `/?${query}`);
  const open = vi.fn();
  const replaceUrl = vi.fn();
  render(BookingDeepLinkHarness, { props: { searchParams: () => params, open, replaceUrl } });
  return { open, replaceUrl };
}

describe('readBookingDeepLink', () => {
  it('?booking=x opens x once, then drops booking= from the address and keeps the rest', async () => {
    const { open, replaceUrl } = mount('view=week&date=2026-12-04&booking=x');
    await tick();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('x');
    expect(replaceUrl).not.toHaveBeenCalled();

    vi.runAllTimers();
    expect(replaceUrl).toHaveBeenCalledTimes(1);
    expect(replaceUrl.mock.calls[0][0].toString()).toBe('view=week&date=2026-12-04');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('no booking= opens nothing and leaves the address alone', async () => {
    const { open, replaceUrl } = mount('view=week');
    await tick();
    vi.runAllTimers();
    expect(open).not.toHaveBeenCalled();
    expect(replaceUrl).not.toHaveBeenCalled();
  });

  it('an id with path characters opens nothing (it would become an API path segment)', async () => {
    const { open } = mount('booking=..%2F..%2Fadmin');
    await tick();
    vi.runAllTimers();
    expect(open).not.toHaveBeenCalled();
  });
});
