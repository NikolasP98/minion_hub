// @vitest-environment happy-dom
/** Spec 199 amendment (owner 2026-12-10): where the WhatsApp dev copies box would be,
 *  ChannelsTab shows the box, the "switched back to PRD" line, or nothing — never two. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';
import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import { env as publicEnv } from '$env/dynamic/public';
import { page } from '$app/state';
import * as hosts from '$lib/state/features/hosts.svelte';
import ChannelsTab from './ChannelsTab.svelte';

vi.mock('$lib/state/channels', () => ({
  channelState: { channels: [], loading: false, error: null, selectedChannelId: null },
  fetchChannels: vi.fn(async () => {}),
  updateChannel: vi.fn(async () => {}),
  deleteChannel: vi.fn(async () => {}),
}));

const HINT = 'wa-dev-copy-no-dev-hint';
// The box only shows its region after its first read, so "no box" is checked on the read itself.
const boxMounted = () =>
  vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('whatsapp-dev-copies'));
const dev = { channel: 'dev', serverId: 'srv-dev' };
const prd = { channel: 'prd', serverId: 'srv-prd' };

function orgWith(channels: Array<typeof dev>) {
  page.data = {
    user: { id: 'u1', role: 'user' },
    activeOrgId: 'org-1',
    hosts: { channels, defaultChannel: 'prd' },
  };
}

function mount(pick: 'dev' | null, channels: Array<typeof dev>) {
  // The store is a module singleton: an org with a dev gateway clears any earlier drop.
  sessionStorage.clear();
  orgWith([prd, dev]);
  hosts.loadHosts();
  if (pick) sessionStorage.setItem('minion-dash-build-channel', pick);
  orgWith(channels);
  hosts.loadHosts();
  render(ChannelsTab);
}

beforeEach(() => {
  pluginNavState.off = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ copies: [] }), { status: 200 })),
  );
});

afterEach(() => {
  pluginNavState.off = null;
  cleanup();
  vi.unstubAllGlobals();
  delete publicEnv.PUBLIC_GATEWAY_BROWSER_SHARED_TOKEN;
  page.data = {};
});

it('box: a DEV pick in an org with a dev gateway shows the dev copies and no hint', async () => {
  mount('dev', [prd, dev]);
  await waitFor(() =>
    expect(screen.getByRole('region', { name: 'WhatsApp dev copies' })).toBeTruthy(),
  );
  expect(screen.queryByTestId(HINT)).toBeNull();
  expect(boxMounted()).toBe(true);
});

it('hint: a DEV pick dropped because the org has no dev gateway shows one line and no box', () => {
  mount('dev', [prd]);
  expect(screen.getByTestId(HINT).textContent).toBe(
    'Build switched back to PRD: this organisation has no dev gateway. WhatsApp dev copies appear in an organisation that has one.',
  );
  expect(boxMounted()).toBe(false);
});

it('nothing: no DEV pick this session, or not a gateway admin, shows neither', () => {
  mount(null, [prd]);
  expect(screen.queryByTestId(HINT)).toBeNull();
  expect(boxMounted()).toBe(false);
  cleanup();

  publicEnv.PUBLIC_GATEWAY_BROWSER_SHARED_TOKEN = 'false';
  mount('dev', [prd]);
  expect(screen.queryByTestId(HINT)).toBeNull();
  expect(boxMounted()).toBe(false);
});

it('an org switch from a dev org to a prd-only org raises the flag; picking a channel clears it', () => {
  mount('dev', [prd, dev]);
  expect(hosts.hostsState.devPickDropped).toBe(false);
  orgWith([prd]);
  hosts.applyOrgAssignedHost();
  expect(hosts.hostsState.devPickDropped).toBe(true);
  hosts.selectChannel('prd');
  expect(hosts.hostsState.devPickDropped).toBe(false);
});
