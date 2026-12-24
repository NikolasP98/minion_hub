// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import PluginChangeSubscriber from './PluginChangeSubscriber.svelte';

const live = vi.hoisted(() => ({
  subscribe:
    vi.fn<(org: string, profile: string, hint: () => void, rejoin: () => void) => () => void>(),
  refresh: vi.fn(async (_reason: string) => {}),
  unsubscribe: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('$lib/realtime/org-events', () => ({ subscribePluginsChanged: live.subscribe }));
vi.mock('$lib/state/plugin-nav.svelte', () => ({ refreshPluginNav: live.refresh }));
vi.mock('$app/navigation', () => ({ invalidate: live.invalidate, invalidateAll: live.invalidate }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it.each([
  { crmView: false, simulation: false },
  { crmView: true, simulation: true },
])('T020 registers no hint subscription under $crmView/$simulation', async (audience) => {
  render(PluginChangeSubscriber, { orgId: 'org-a', profileId: 'profile-a', ...audience });
  await tick();
  expect(live.subscribe).not.toHaveBeenCalled();
});

it('T020 refreshes only inventory on a hint or rejoin and leaves on a scope change', async () => {
  live.subscribe.mockReturnValue(live.unsubscribe);
  const mounted = render(PluginChangeSubscriber, {
    orgId: 'org-a',
    profileId: 'profile-a',
    crmView: true,
    simulation: false,
  });
  await tick();
  const [org, profile, hint, rejoin] = live.subscribe.mock.calls[0];
  expect([org, profile]).toEqual(['org-a', 'profile-a']);
  hint();
  rejoin();
  expect(live.refresh.mock.calls).toEqual([['background'], ['background']]);
  expect(live.invalidate).not.toHaveBeenCalled();
  await mounted.rerender({ orgId: 'org-b', profileId: 'profile-b' });
  expect(live.unsubscribe).toHaveBeenCalledOnce();
  expect(live.subscribe.mock.calls[1].slice(0, 2)).toEqual(['org-b', 'profile-b']);
});
