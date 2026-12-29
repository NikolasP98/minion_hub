// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import * as m from '$lib/paraglide/messages';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';
import Socials from './+page.svelte';

vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true }));
vi.mock('$lib/navigation', () => ({ goto: vi.fn() }));

afterEach(() => {
  cleanup();
  pluginNavState.off = null;
});

it.each(['whatsapp', 'meta-graph'])(
  'M7 retains the rendered Socials dashboard with %s Off',
  (plugin) => {
    pluginNavState.off = [plugin];
    const data = {
      ads: {
        hasConnection: false,
        range: {},
        extent: { minDate: null, maxDate: null },
        kpis: null,
        series: [],
        campaigns: [],
        posts: [],
      },
    } as unknown as ComponentProps<typeof Socials>['data'];
    const view = render(Socials, { data });
    expect(view.getByRole('heading', { name: m.nav_ads() })).toBeTruthy();
    expect(view.getByText(m.ads_empty_dashboard_desc())).toBeTruthy();
  },
);
