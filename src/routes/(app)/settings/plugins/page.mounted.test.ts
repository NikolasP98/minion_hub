// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { displayedGatewayTarget } from '$lib/dev-gateway-selection';
import { page } from '../../../../../tests/fixtures/pending-submission/page.svelte';

vi.mock('$app/state', () => import('../../../../../tests/fixtures/pending-submission/page.svelte'));
const nav = vi.hoisted(() => ({
  invalidate: vi.fn(async (_key: string) => {}),
  invalidateAll: vi.fn(async () => {}),
}));
vi.mock('$app/navigation', () => nav);
// The iframe bridge is out of scope here: a Svelte 5 component is a function.
vi.mock('$lib/plugins/PluginIframe.svelte', () => ({ default: () => {} }));
const navStore = vi.hoisted(() => ({ setPluginEnabled: vi.fn() }));
vi.mock('$lib/state/plugin-nav.svelte', async (load) => ({
  ...(await load<typeof import('$lib/state/plugin-nav.svelte')>()),
  setPluginEnabled: navStore.setPluginEnabled,
}));

import PluginsPage from './+page.svelte';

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
  gatewayBaseUrl: 'http://gateway.invalid',
  orgId: 'org-a',
  gatewayId: 'gateway-a',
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
  api.mockReset().mockImplementation(async () => answer());
  answer = () => Response.json({ ok: true });
  displayedGatewayTarget({
    activeOrgId: 'org-a',
    hosts: { activeChannel: 'dev', channels: [{ channel: 'dev', gatewayId: 'gateway-a' }] },
  });
  page.url = new URL('http://localhost/settings/plugins');
  vi.stubGlobal('fetch', api);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings → Plugins toggle (spec 168 owner rule, item 118 review)', () => {
  it('a successful WhatsApp toggle invalidates the shared app:plugins layout bundle that Home reads', async () => {
    render(PluginsPage, { props: { data: data([entry('whatsapp', 'WhatsApp')]) as never } });
    await settle();
    await fireEvent.click(screen.getByLabelText(`${m.pluginsPage_disable()} WhatsApp`));
    await settle();
    expect(api).toHaveBeenCalledWith(
      '/api/plugins/whatsapp/toggle',
      expect.objectContaining({
        body: JSON.stringify({ enabled: false, orgId: 'org-a', gatewayId: 'gateway-a' }),
      }),
    );
    expect(navStore.setPluginEnabled).toHaveBeenCalledWith('whatsapp', false);
    expect(nav.invalidate).toHaveBeenCalledWith('app:plugins');
    expect(nav.invalidateAll).not.toHaveBeenCalled();
  });

  it('blocks a refreshed B manifest after routing switches from A to B and back to A', async () => {
    let routedGateway = 'gateway-a';
    let saved = 0;
    api.mockImplementationOnce(async (_url, init) => {
      if (JSON.parse(String(init?.body)).gatewayId === routedGateway) saved++;
      return Response.json({ ok: true });
    });
    const view = render(PluginsPage, {
      props: { data: data([entry('whatsapp', 'WhatsApp')]) as never },
    });
    routedGateway = 'gateway-b';
    await view.rerender({
      data: {
        ...data([entry('whatsapp', 'Refreshed WhatsApp')]),
        gatewayId: routedGateway,
      } as never,
    });
    routedGateway = 'gateway-a';
    await fireEvent.click(screen.getByLabelText(`${m.pluginsPage_disable()} Refreshed WhatsApp`));
    await settle();
    expect(api).not.toHaveBeenCalled();
    expect(saved).toBe(0);
    expect(screen.getByRole('alert').textContent).toContain(m.gateway_target_reload());
    expect(navStore.setPluginEnabled).not.toHaveBeenCalled();
    expect(nav.invalidate).not.toHaveBeenCalled();
  });

  it('a refused toggle, or another plugin, leaves the layout bundle alone', async () => {
    answer = () => Response.json({ error: 'nope' }, { status: 500 });
    const view = render(PluginsPage, {
      props: { data: data([entry('whatsapp', 'WhatsApp')]) as never },
    });
    await settle();
    await fireEvent.click(screen.getByLabelText(`${m.pluginsPage_disable()} WhatsApp`));
    await settle();
    expect(nav.invalidate).not.toHaveBeenCalled();
    view.unmount();
    answer = () => Response.json({ ok: true });
    render(PluginsPage, { props: { data: data([entry('telegram', 'Telegram')]) as never } });
    await settle();
    await fireEvent.click(screen.getByLabelText(`${m.pluginsPage_disable()} Telegram`));
    await settle();
    expect(navStore.setPluginEnabled).toHaveBeenCalledWith('telegram', false);
    expect(nav.invalidate).not.toHaveBeenCalled();
  });
});
