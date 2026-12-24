// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { page } from '../../../../../tests/fixtures/pending-submission/page.svelte';

vi.mock('$app/state', () => import('../../../../../tests/fixtures/pending-submission/page.svelte'));
const nav = vi.hoisted(() => ({
  invalidate: vi.fn(async (_key: string) => {}),
  invalidateAll: vi.fn(async () => {}),
}));
vi.mock('$app/navigation', () => nav);
vi.mock(
  '$lib/plugins/PluginIframe.svelte',
  () => import('../../../../../tests/fixtures/plugin-off/PluginFrameStub.svelte'),
);
vi.mock('$lib/services/gateway/platform-admin-methods', async (original) => ({
  ...(await original<typeof import('$lib/services/gateway/platform-admin-methods')>()),
  gatewayMethodAllowed: () => true,
}));
const navStore = vi.hoisted(() => ({
  setPluginEnabled: vi.fn(),
  refreshPluginNav: vi.fn(async () => {}),
}));
vi.mock('$lib/state/plugin-nav.svelte', async (load) => ({
  ...(await load<typeof import('$lib/state/plugin-nav.svelte')>()),
  setPluginEnabled: navStore.setPluginEnabled,
  refreshPluginNav: navStore.refreshPluginNav,
}));

import PluginsPage from './+page.svelte';
import { summarizeOffSenders } from '$server/services/plugin-off-senders';
import { waSenderFixtures } from '../../../../../tests/fixtures/plugin-off/senders';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';

const entry = (pluginId: string, title: string) => ({
  pluginId,
  title,
  slot: 'settings.plugins',
  entrypoint: `/plugins/${pluginId}/settings`,
  enabled: true,
  status: 'ok',
});
const data = (entries: ReturnType<typeof entry>[]) => ({
  entries,
  offEntries: [],
  orgId: 'org-a',
  buildChannel: 'dev',
  gatewayId: 'gw-a',
  gatewayBaseUrl: 'http://gateway.invalid',
  hubOrigin: 'http://localhost',
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await tick();
  }
}

let answer: () => Response;
const api = vi.fn(async (_url: string, _init?: RequestInit) => answer());

beforeEach(() => {
  nav.invalidate.mockClear();
  nav.invalidateAll.mockClear();
  navStore.setPluginEnabled.mockClear();
  navStore.refreshPluginNav.mockClear();
  api.mockClear();
  answer = () => Response.json({ ok: true });
  page.url = new URL('http://localhost/settings/plugins');
  pluginNavState.scope = { orgId: 'org-a', gatewayId: 'gw-a', buildChannel: 'dev' };
  pluginNavState.off = [];
  pluginNavState.settingsByPluginId = {};
  pluginNavState.moduleFlags = {};
  vi.stubGlobal('fetch', api);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings → Plugins toggle (spec 208)', () => {
  it('reruns its own loader and refreshes the store after a successful toggle', async () => {
    render(PluginsPage, { props: { data: data([entry('whatsapp', 'WhatsApp')]) as never } });
    await settle();
    await fireEvent.click(screen.getByLabelText(`${m.pluginsPage_disable()} WhatsApp`));
    await settle();
    expect(api).toHaveBeenCalledWith('/api/plugins/whatsapp/toggle', expect.anything());
    expect(nav.invalidate).toHaveBeenCalledWith('settings:plugins');
    expect(navStore.refreshPluginNav).toHaveBeenCalledOnce();
    expect(nav.invalidate).not.toHaveBeenCalledWith('app:plugins');
    expect(nav.invalidateAll).not.toHaveBeenCalled();
  });

  it('refreshes after a completed 502 because the switch might already have committed', async () => {
    answer = () => Response.json({ error: 'nope' }, { status: 502 });
    render(PluginsPage, {
      props: { data: data([entry('whatsapp', 'WhatsApp')]) as never },
    });
    await settle();
    await fireEvent.click(screen.getByLabelText(`${m.pluginsPage_disable()} WhatsApp`));
    await settle();
    expect(nav.invalidate).toHaveBeenCalledWith('settings:plugins');
    expect(navStore.refreshPluginNav).toHaveBeenCalledOnce();
  });

  it('shows a retained Meta enable switch with the dev gateway label while Meta is off', async () => {
    pluginNavState.off = ['meta-graph'];
    const off = {
      pluginId: 'meta-graph',
      title: 'Meta',
      description: 'Meta settings',
      orgEnabled: false,
    };
    render(PluginsPage, { props: { data: { ...data([]), offEntries: [off] } as never } });
    await settle();
    expect(screen.getByLabelText(`${m.pluginsPage_enable()} Meta`)).toBeEnabled();
    expect(screen.getByText('Dev gateway')).toBeVisible();
    expect(document.querySelector('[data-plugin-off-row="meta-graph"]')).not.toBeNull();
  });

  it('W0-8 retains the same frame on the same gateway after a failed read, then drops it on target drift', async () => {
    const meta = entry('meta-graph', 'Meta');
    const first = data([meta]);
    const view = render(PluginsPage, { props: { data: first as never } });
    await settle();
    const initialFrame = view.container.querySelector('[data-fixture-frame="meta-graph"]');
    expect(initialFrame).not.toBeNull();
    await view.rerender({
      data: { ...first, entries: [], error: 'plugin_inventory_unavailable' } as never,
    });
    await settle();
    expect(view.container.querySelector('[data-fixture-frame="meta-graph"]')).toBe(initialFrame);
    await view.rerender({
      data: {
        ...first,
        gatewayId: 'gw-replacement',
        entries: [],
        error: 'plugin_inventory_unavailable',
      } as never,
    });
    await settle();
    expect(view.container.querySelector('[data-fixture-frame="meta-graph"]')).toBeNull();
    expect(initialFrame?.isConnected).toBe(false);
  });

  it('T036 leaves the Meta settings panel available when WhatsApp and the Ads module are Off', async () => {
    pluginNavState.scope = { orgId: 'org-a', gatewayId: 'gw-a', buildChannel: 'dev' };
    pluginNavState.off = ['whatsapp'];
    pluginNavState.moduleFlags = { ads: false };
    const view = render(PluginsPage, {
      props: {
        data: data([entry('meta-graph', 'Meta'), entry('whatsapp', 'WhatsApp')]) as never,
      },
    });
    await settle();
    expect(view.container.querySelector('[data-fixture-frame="meta-graph"]')).not.toBeNull();
    expect(view.container.querySelector('[data-fixture-frame="whatsapp"]')).toBeNull();
  });

  it('T031 shows only confirmed sender counts and a separate qualified flow warning', async () => {
    pluginNavState.off = ['whatsapp'];
    const off = { pluginId: 'whatsapp', title: 'WhatsApp', description: '', orgEnabled: false };
    const seed = { ...data([]), offEntries: [off] };
    const flow = summarizeOffSenders(['whatsapp'], {
      flows: [JSON.stringify([waSenderFixtures.flow])],
    });
    const view = render(PluginsPage, {
      props: {
        data: { ...seed, offSenderSummary: [flow.whatsapp] } as never,
      },
    });
    expect(screen.queryByText(/Existing automations still sending/)).toBeNull();
    expect(screen.getByText('Existing flows may still send on this channel.')).toBeTruthy();
    const senders = summarizeOffSenders(['whatsapp'], {
      reminder: waSenderFixtures.reminders[3].config,
      rules: waSenderFixtures.rules,
      doors: [{ kind: 'form', active: true, followUp: { enabled: true } }],
    });
    await view.rerender({
      data: {
        ...seed,
        offSenderSummary: [senders.whatsapp],
      } as never,
    });
    await settle();
    expect(screen.getByText('Existing automations still sending: 3')).toBeTruthy();
    expect(screen.queryByText(/Existing flows may still send/)).toBeNull();
  });

  it('W0-8 removes the previous organization’s frame as soon as the inventory scope retires', async () => {
    const view = render(PluginsPage, {
      props: { data: data([entry('whatsapp', 'WhatsApp')]) as never },
    });
    await settle();
    const frame = view.container.querySelector('[data-fixture-frame="whatsapp"]');
    expect(frame).not.toBeNull();
    pluginNavState.scope = null;
    pluginNavState.off = null;
    await settle();
    expect(frame?.isConnected).toBe(false);
  });
});
