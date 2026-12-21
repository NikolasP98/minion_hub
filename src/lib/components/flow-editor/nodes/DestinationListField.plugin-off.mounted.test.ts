// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';
import { waSenderFixtures } from '../../../../../tests/fixtures/plugin-off/senders';
import DestinationListField from './DestinationListField.svelte';

vi.mock('$lib/state/features/channel-sources.svelte', () => ({
  channelPlugins: () => [{ id: 'telegram', label: 'Telegram' }],
  accountsFor: () => [],
  identitiesFor: () => [],
  ensureChannelPlugins: vi.fn(),
  ensureChannelStatus: vi.fn(),
  ensureRegisteredIdentities: vi.fn(),
}));
vi.mock('$lib/state/gateway', () => ({ conn: { connected: false } }));

afterEach(() => {
  cleanup();
  pluginNavState.off = null;
});

it('M6 labels the shared flow-only sender with a qualified warning and retains Telegram', () => {
  pluginNavState.off = ['whatsapp'];
  const view = render(DestinationListField, {
    value: { ...waSenderFixtures.flow.data, destinations: [] },
    onChange: vi.fn(),
  });
  expect(view.getByText(m.plugin_flow_may_send())).toBeTruthy();
  expect(view.queryByText(m.plugin_channels_unavailable())).toBeNull();
  expect(view.getByRole('option', { name: 'Telegram' })).toBeTruthy();
  expect(view.queryByRole('option', { name: 'whatsapp' })).toBeNull();
  expect(view.queryByLabelText('Sending account')).toBeNull();
});
