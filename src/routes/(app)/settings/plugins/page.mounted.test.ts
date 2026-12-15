// @vitest-environment happy-dom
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
const frame = vi.hoisted(() => vi.fn(() => {}));
vi.mock('$lib/plugins/PluginIframe.svelte', () => ({ default: frame }));
vi.mock('$lib/services/gateway/platform-admin-methods', () => ({
  PLUGIN_RPC: 'plugins.rpc',
  gatewayMethodAllowed: () => true,
}));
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
  whatsappTarget: { orgId: 'org-a', channel: 'prd', gatewayId: 'gateway-a', acquiredAt: '123' },
  whatsappEnabled: true,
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
  nav.invalidate.mockReset().mockResolvedValue(undefined);
  frame.mockClear();
  page.data = { ...page.data, whatsappEnabled: true } as typeof page.data;
  nav.invalidateAll.mockClear();
  navStore.setPluginEnabled.mockClear();
  api.mockClear();
  answer = () => Response.json({ ok: true });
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
        body: JSON.stringify({ enabled: false, target: data([]).whatsappTarget }),
      }),
    );
    expect(navStore.setPluginEnabled).not.toHaveBeenCalled();
    expect(nav.invalidate).toHaveBeenCalledWith('app:plugins');
    expect(nav.invalidateAll).not.toHaveBeenCalled();
  });

  it('a persisted Off beats a stale On manifest, including after gateway sync fails', async () => {
    const viewData = data([entry('whatsapp', 'WhatsApp')]);
    const view = render(PluginsPage, { props: { data: viewData as never } });
    await settle();
    expect(frame).toHaveBeenCalledTimes(1);

    answer = () => Response.json({ error: 'gateway sync failed' }, { status: 502 });
    nav.invalidate.mockImplementationOnce(async () => {
      await view.rerender({ data: { ...viewData, whatsappEnabled: false } as never });
    });
    await fireEvent.click(screen.getByLabelText(`${m.pluginsPage_disable()} WhatsApp`));
    await settle();
    expect(nav.invalidate).toHaveBeenCalledWith('app:plugins');
    expect(screen.getByLabelText(`${m.pluginsPage_enable()} WhatsApp`)).toBeTruthy();
    expect(screen.queryByText(m.pluginsPage_saveButton())).toBeNull();
    expect(frame).toHaveBeenCalledTimes(1);
  });

  it('a refused toggle, or another plugin, leaves the layout bundle alone', async () => {
    answer = () => Response.json({ error: 'nope' }, { status: 403 });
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
