// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { channelState } from '$lib/state/channels';
import { configState } from '$lib/state/config/config.svelte';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';
import * as m from '$lib/paraglide/messages';
import type { Channel } from '$lib/types/channels';
import ChannelCard from './ChannelCard.svelte';

const { readConfig, sendRequest } = vi.hoisted(() => ({
  readConfig: vi.fn(),
  sendRequest: vi.fn(),
}));
vi.mock('$lib/state/config/config.svelte', async (original) => ({
  ...(await original<typeof import('$lib/state/config/config.svelte')>()),
  loadConfig: readConfig,
}));
vi.mock('$lib/services/gateway.svelte', async (original) => ({
  ...(await original<typeof import('$lib/services/gateway.svelte')>()),
  sendRequest,
}));
vi.mock('$lib/services/gateway/platform-admin-methods', async (original) => ({
  ...(await original<typeof import('$lib/services/gateway/platform-admin-methods')>()),
  gatewayMethodAllowed: () => true,
}));

const channel: Channel = {
  id: 'whatsapp-row',
  serverId: 'demo',
  type: 'whatsapp',
  source: 'hub',
  label: 'Demo WhatsApp',
  credentialsMeta: { dmPolicy: 'pairing', allowFrom: 'unused' },
  status: 'active',
  replies: 'bound',
  allowFrom: ['*'],
  createdAt: 0,
  updatedAt: 0,
};
const collection = '/api/servers/demo/channels';
const resource = `${collection}/whatsapp-row`;

function stubFetch() {
  let saved = { ...channel };
  const writes: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/assignments')) return Response.json({ assignments: [] });
      if (url === collection) return Response.json({ channels: [saved] });
      if (init?.method === 'PUT' && typeof init.body === 'string') {
        const body = JSON.parse(init.body);
        writes.push({ url, method: init.method, body });
        saved = { ...saved, ...body };
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
  return writes;
}

afterEach(() => {
  cleanup();
  channelState.channels = [];
  pluginNavState.off = null;
  configState.baseHash = '';
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it.each(['Off', 'account replacement', 'unmount', 'same account On'] as const)(
  'M9 dispatches a held markOnline write only for the current On card (%s)',
  async (transition) => {
    stubFetch();
    pluginNavState.off = [];
    configState.baseHash = '';
    const read = Promise.withResolvers<void>();
    readConfig.mockReturnValue(read.promise);
    sendRequest.mockResolvedValue({ reloadMode: 'hot' });
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    const gateway = { ...channel, id: 'gw:whatsapp:original', source: 'gateway' as const };
    const card = render(ChannelCard, {
      channel: gateway,
      serverId: channel.serverId,
      expanded: true,
    });
    await fireEvent.click(card.getByRole('switch', { name: m.channel_markOnlineLabel() }));
    expect(readConfig).toHaveBeenCalledOnce();
    if (transition === 'Off') pluginNavState.off = ['whatsapp'];
    if (transition === 'account replacement')
      await card.rerender({ channel: { ...gateway, id: 'gw:whatsapp:replacement' } });
    if (transition === 'unmount') card.unmount();
    await tick();
    configState.baseHash = 'fixture-hash';
    read.resolve();
    await read.promise;
    await tick();
    if (transition === 'same account On') {
      expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
        'config.patch',
        expect.objectContaining({
          raw: JSON.stringify({
            channels: { whatsapp: { accounts: { original: { markOnline: true } } } },
          }),
        }),
      );
    } else {
      expect(sendRequest).not.toHaveBeenCalled();
    }
  },
);

it('uses the Hub row to display, save and refresh reply behavior', async () => {
  const writes = stubFetch();
  const card = render(ChannelCard, { channel, serverId: channel.serverId, expanded: true });
  const receive = card.getByRole('button', { name: 'Receive-only' });
  const allowlist = card.getByRole('button', { name: 'Allowlist' });
  const open = card.getByRole('button', { name: 'Open' });
  expect(open.getAttribute('aria-pressed')).toBe('true');
  expect(card.queryByText('DM Policy:')).toBeNull();

  await fireEvent.click(receive);
  await waitFor(() => expect(channelState.channels[0]?.replies).toBe('none'));
  expect(writes).toEqual([{ url: resource, method: 'PUT', body: { replies: 'none' } }]);
  await card.rerender({ channel: channelState.channels[0] });
  await waitFor(() => expect(receive.getAttribute('aria-pressed')).toBe('true'));

  await fireEvent.click(allowlist);
  await waitFor(() => expect(channelState.channels[0]?.allowFrom).toEqual([]));
  expect(writes[1]).toEqual({
    url: resource,
    method: 'PUT',
    body: { replies: 'bound', allowFrom: [] },
  });
  await card.rerender({ channel: channelState.channels[0] });
  expect(card.getByRole('textbox', { name: /Allowed senders/ })).toBeTruthy();
});

it('edits only the label on the Hub card', async () => {
  stubFetch();
  const onsave = vi.fn(async () => {});
  const card = render(ChannelCard, { channel, serverId: channel.serverId, expanded: true, onsave });

  await fireEvent.click(card.getByRole('button', { name: 'Edit' }));
  const label = card.getByRole('textbox', { name: 'Label' });
  expect(card.queryByLabelText(/DM policy/i)).toBeNull();
  expect(card.queryByLabelText(/Allow from/i)).toBeNull();

  await fireEvent.input(label, { target: { value: '  Front desk  ' } });
  await fireEvent.change(label);
  await waitFor(() => expect(onsave).toHaveBeenCalledExactlyOnceWith({ label: 'Front desk' }));
});

it('shows gateway-reported DM policy without exposing the Hub Behavior controls', () => {
  stubFetch();
  const card = render(ChannelCard, {
    channel: { ...channel, id: 'gw:whatsapp:demo', source: 'gateway', replies: undefined },
    serverId: channel.serverId,
    expanded: true,
  });

  expect(card.queryByRole('heading', { name: 'Behavior' })).toBeNull();
  expect(card.getByText('DM Policy:')).toBeTruthy();
  expect(card.getByText('pairing')).toBeTruthy();
});
