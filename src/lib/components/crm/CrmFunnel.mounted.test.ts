// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import CrmFunnel from './CrmFunnel.svelte';

vi.mock('$app/navigation', () => ({ invalidate: vi.fn(async () => {}) }));
vi.mock('$lib/access/premium', () => ({
  hasFeature: () => true,
  isPremiumResponse: () => false,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('does not treat an Off projection as a first-time analysis, including after remount', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const props = {
    contactId: 'contact-a',
    customFields: {},
    inbound: 4,
    canAnalyzeFunnel: false,
    analysisScope: 'off:1',
  };
  const first = render(CrmFunnel, { props });
  await tick();
  expect(first.container.querySelector('.reanalyze')).toBeNull();
  first.unmount();
  const second = render(CrmFunnel, { props });
  await tick();
  expect(second.container.querySelector('.reanalyze')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('keeps a current suggestion and drops a pending response across Off and re-enable', async () => {
  const fresh = () =>
    Response.json({
      stage: 'opportunity',
      reason: 'Synthetic permitted hint',
      applied: false,
    });
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const request = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockImplementationOnce(async () => fresh())
    .mockImplementationOnce(() => pending);
  vi.stubGlobal('fetch', request);
  const pinned = { _funnel: { stage: 'lead', auto: false } };
  const on = {
    contactId: 'contact-a',
    customFields: pinned,
    inbound: 4,
    canAnalyzeFunnel: true,
    analysisScope: 'on:0',
  };
  const card = render(CrmFunnel, { props: on });
  await fireEvent.click(card.container.querySelector('.reanalyze')!);
  expect(await screen.findByText(/Synthetic permitted hint/)).toBeTruthy();
  await card.rerender(on);
  expect(screen.queryByText(/Synthetic permitted hint/)).toBeTruthy();
  await fireEvent.click(card.container.querySelector('.reanalyze')!);
  expect(request).toHaveBeenCalledTimes(2);

  await card.rerender({ ...on, canAnalyzeFunnel: false, analysisScope: 'off:1' });
  expect(request.mock.calls[1]?.[1].signal?.aborted).toBe(true);
  expect(screen.queryByText(/Synthetic permitted hint/)).toBeNull();
  await card.rerender({ ...on, analysisScope: 'on:2' });
  release(fresh());
  await tick();
  expect(screen.queryByText(/Synthetic permitted hint/)).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
  expect(card.container.querySelector('.reanalyze')).toBeTruthy();
});
