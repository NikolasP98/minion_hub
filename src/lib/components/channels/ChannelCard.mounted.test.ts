// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { channelState } from '$lib/state/channels';
import type { Channel } from '$lib/types/channels';
import ChannelCard from './ChannelCard.svelte';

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
  vi.unstubAllGlobals();
});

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
