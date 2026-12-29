// @vitest-environment happy-dom
/** Spec 208 D11. Scenarios carried forward from Hub #853: switching WhatsApp Off closes an open WhatsApp wizard
 *  (QR and pairing control gone) and leaves an open Telegram wizard alone. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { page } from '../../../../tests/fixtures/pending-submission/page.svelte';
vi.mock('$app/state', () => import('../../../../tests/fixtures/pending-submission/page.svelte'));
import * as hosts from '$lib/state/features/hosts.svelte';
import * as m from '$lib/paraglide/messages';
import ChannelsTab from './ChannelsTab.svelte';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';
import { configState } from '$lib/state/config/config.svelte';

const { pair, patch, readConfig } = vi.hoisted(() => ({
  pair: vi.fn(),
  patch: vi.fn(),
  readConfig: vi.fn(),
}));
vi.mock('$lib/state/config/config.svelte', async (original) => ({
  ...(await original<typeof import('$lib/state/config/config.svelte')>()),
  loadConfig: readConfig,
}));
const initialPageData = page.data;

vi.mock('$lib/state/channels', () => ({
  channelState: { channels: [], loading: false, error: null, selectedChannelId: null },
  fetchChannels: vi.fn(async () => {}),
  updateChannel: vi.fn(async () => {}),
  deleteChannel: vi.fn(async () => {}),
}));

vi.mock('$lib/services/gateway.svelte', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requestWhatsAppPair: pair,
  sendRequest: patch,
}));

const setSwitch = (on: boolean) => {
  pluginNavState.off = on ? [] : ['whatsapp'];
};

function openWizard(group: string) {
  const section = screen.getByRole('heading', { name: group }).closest('section')!;
  return fireEvent.click(
    within(section as HTMLElement).getByRole('button', { name: /add account/i }),
  );
}

beforeEach(() => {
  pair.mockReset();
  patch.mockReset();
  readConfig.mockReset();
  configState.baseHash = '';
  pair.mockReturnValue(new Promise(() => {}));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
  );
  sessionStorage.clear();
  setSwitch(true);
  page.data = {
    ...initialPageData,
    user: { ...initialPageData.user, id: 'u1', role: 'user' },
    activeOrgId: 'org-1',
    hosts: { channels: [{ channel: 'prd', serverId: 'srv-prd' }], defaultChannel: 'prd' },
  } as typeof page.data;
  hosts.loadHosts();
  render(ChannelsTab);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  page.data = initialPageData;
  pluginNavState.off = null;
});

it('Off closes an open WhatsApp wizard: QR and pairing control gone, no further pairing call', async () => {
  expect(screen.getByText(m.channel_accountsSubtitle())).toBeTruthy();
  await openWizard('WhatsApp');
  await fireEvent.click(screen.getByRole('button', { name: m.channel_startQrPairing() }));
  expect(pair).toHaveBeenCalledTimes(1);
  window.dispatchEvent(
    new CustomEvent('channels.whatsapp.qr', { detail: { channelId: 'pending', qrData: 'qr-1' } }),
  );
  await waitFor(() => expect(screen.getByText(m.channel_scanWithWhatsApp())).toBeTruthy());

  setSwitch(false);
  await tick();
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'WhatsApp' })).toBeNull());
  await waitFor(() => expect(screen.queryByText(m.channel_scanWithWhatsApp())).toBeNull());
  expect(screen.queryByRole('button', { name: m.channel_startQrPairing() })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'WhatsApp' })).toBeNull();
  // Copy no longer advertises WhatsApp registration.
  expect(screen.getByText(m.channel_accountsSubtitleAvailable())).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/WhatsApp/);

  // Back On: the wizard does not come back by itself; no pairing call was made meanwhile.
  setSwitch(true);
  await tick();
  expect(screen.queryByRole('button', { name: m.channel_startQrPairing() })).toBeNull();
  expect(pair).toHaveBeenCalledTimes(1);
});

it('Off leaves an open Telegram wizard open', async () => {
  await openWizard('Telegram');
  expect(screen.getByText(m.channelWizard_telegramHint())).toBeTruthy();
  setSwitch(false);
  await tick();
  expect(screen.getByText(m.channelWizard_telegramHint())).toBeTruthy();
  expect(pair).not.toHaveBeenCalled();
});

it('M9 retires a held WhatsApp Comms write after the committed Off hint and keeps Telegram editable', async () => {
  let release!: () => void;
  readConfig.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  patch.mockResolvedValue({ reloadMode: 'hot' });
  const toggle = (group: string) =>
    within(screen.getByRole('heading', { name: group }).closest('section')!).getByRole('switch');
  await fireEvent.click(toggle('WhatsApp'));
  expect(readConfig).toHaveBeenCalledOnce();
  setSwitch(false);
  await tick();
  configState.baseHash = 'synthetic-hash';
  release();
  await tick();
  expect(screen.queryByRole('heading', { name: 'WhatsApp' })).toBeNull();
  expect(patch).not.toHaveBeenCalled();
  await fireEvent.click(toggle('Telegram'));
  expect(patch).toHaveBeenCalledWith(
    'config.patch',
    expect.objectContaining({ raw: expect.stringContaining('telegram') }),
  );
});
