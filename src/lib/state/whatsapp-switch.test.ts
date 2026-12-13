// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  page: { data: {} as Record<string, unknown>, status: 200, url: new URL('http://localhost/home') },
}));
// The layout reload re-renders with what the server holds now.
const server = vi.hoisted(() => ({ on: true }));
const nav = vi.hoisted(() => ({
  invalidateAll: vi.fn(async () => {
    state.page.data = { ...state.page.data, whatsappEnabled: server.on };
  }),
}));
const plugins = vi.hoisted(() => ({ setPluginEnabled: vi.fn() }));
const hosts = vi.hoisted(() => ({ hostsState: { activeChannel: 'prd' as string | null } }));
vi.mock('$app/navigation', () => nav);
vi.mock('$app/state', () => state);
vi.mock('$lib/state/plugin-nav.svelte', () => plugins);
vi.mock('$lib/state/features/hosts.svelte', () => hosts);

const { whatsappOn, watchWhatsAppSwitch, WHATSAPP_SWITCH_RECHECK_MS } =
  await import('./whatsapp-switch.svelte');

let answer: boolean;
const fetchSwitch = vi.fn();
const settle = () => new Promise((r) => setTimeout(r, 0));
const focus = () => window.dispatchEvent(new Event('focus'));
/** Reads that answer only when the test says so, in any order. */
function heldReads() {
  const held: Array<(res: Response) => void> = [];
  fetchSwitch.mockImplementation(() => new Promise<Response>((r) => held.push(r)));
  return held;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.page.data = { activeOrgId: 'org-a' };
  state.page.status = 200;
  state.page.url = new URL('http://localhost/home');
  hosts.hostsState.activeChannel = 'prd';
  server.on = true;
  fetchSwitch.mockImplementation(async () => Response.json({ enabled: answer }));
  vi.stubGlobal('fetch', fetchSwitch);
});
afterEach(() => vi.unstubAllGlobals());

describe('WhatsApp switch in an already-open tab (spec 168 owner rule)', () => {
  it('reads absent as on and false as off', () => {
    expect(whatsappOn()).toBe(true);
    state.page.data.whatsappEnabled = false;
    expect(whatsappOn()).toBe(false);
  });

  it('on focus reloads the data only when the persisted switch differs from what it rendered', async () => {
    const stop = watchWhatsAppSwitch();
    answer = true;
    focus();
    await settle();
    expect(fetchSwitch).toHaveBeenCalledWith(
      '/api/plugins/whatsapp-switch?orgId=org-a&buildChannel=prd',
      { cache: 'no-store' },
    );
    expect(nav.invalidateAll).not.toHaveBeenCalled();

    answer = server.on = false; // another tab or admin switched it off
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(plugins.setPluginEnabled).toHaveBeenCalledWith('whatsapp', false);
    expect(nav.invalidateAll).toHaveBeenCalledTimes(1);

    stop();
    focus();
    await settle();
    expect(fetchSwitch).toHaveBeenCalledTimes(2);
  });

  it('counts an authoritative 404 plugin_disabled as Off and ignores other failures', async () => {
    const stop = watchWhatsAppSwitch();
    fetchSwitch.mockResolvedValueOnce(Response.json({ error: 'forbidden' }, { status: 403 }));
    focus();
    await settle();
    fetchSwitch.mockResolvedValueOnce(Response.json({ error: 'Not found' }, { status: 404 }));
    focus();
    await settle();
    expect(plugins.setPluginEnabled).not.toHaveBeenCalled();

    server.on = false;
    fetchSwitch.mockResolvedValueOnce(Response.json({ code: 'plugin_disabled' }, { status: 404 }));
    focus();
    await settle();
    expect(plugins.setPluginEnabled).toHaveBeenCalledExactlyOnceWith('whatsapp', false);
    expect(nav.invalidateAll).toHaveBeenCalledTimes(1);
    stop();
  });

  it.each([
    ['organisation', () => (state.page.data = { activeOrgId: 'org-b' })],
    ['build channel', () => (hosts.hostsState.activeChannel = 'dev')],
  ])('drops an answer for the previous %s and asks again', async (_what, move) => {
    const held = heldReads();
    const stop = watchWhatsAppSwitch();
    focus();
    await settle();
    move(); // switched while org A / prd was being read
    held[0](Response.json({ enabled: false })); // org A / prd is Off
    await settle();
    expect(plugins.setPluginEnabled).not.toHaveBeenCalled();
    expect(fetchSwitch).toHaveBeenCalledTimes(2); // the follow-up read for the new key
    held[1](Response.json({ enabled: true })); // the new key is On, as rendered
    await settle();
    expect(plugins.setPluginEnabled).not.toHaveBeenCalled();
    expect(nav.invalidateAll).not.toHaveBeenCalled();
    stop();
  });

  it('drops an answer read before this tab reloaded the switch itself', async () => {
    const held = heldReads();
    const stop = watchWhatsAppSwitch();
    focus();
    await settle();
    state.page.data = { ...state.page.data, whatsappEnabled: false }; // this tab's toggle reloaded Off
    held[0](Response.json({ enabled: true })); // answered before the toggle landed
    await settle();
    expect(plugins.setPluginEnabled).not.toHaveBeenCalled();
    held[1](Response.json({ enabled: false }));
    await settle();
    expect(plugins.setPluginEnabled).not.toHaveBeenCalled();
    expect(whatsappOn()).toBe(false);
    stop();
  });

  it('rapid toggles: a focus during a read queues one follow-up and the newest answer wins', async () => {
    const held = heldReads();
    const stop = watchWhatsAppSwitch();
    focus();
    await settle();
    server.on = false;
    focus(); // Off, then back On, while the first read is busy: one follow-up, not three reads
    focus();
    server.on = true;
    focus();
    await settle();
    expect(fetchSwitch).toHaveBeenCalledTimes(1);

    server.on = false;
    held[0](Response.json({ enabled: false }));
    await settle();
    expect(plugins.setPluginEnabled).toHaveBeenLastCalledWith('whatsapp', false);
    expect(fetchSwitch).toHaveBeenCalledTimes(2);
    server.on = true;
    held[1](Response.json({ enabled: true }));
    await settle();
    expect(plugins.setPluginEnabled).toHaveBeenLastCalledWith('whatsapp', true);
    expect(whatsappOn()).toBe(true);
    expect(fetchSwitch).toHaveBeenCalledTimes(2);
    stop();
  });

  it('rechecks a continuously visible tab and stops when the layout unmounts', async () => {
    vi.useFakeTimers();
    const stop = watchWhatsAppSwitch();
    try {
      answer = server.on = false;
      await vi.advanceTimersByTimeAsync(WHATSAPP_SWITCH_RECHECK_MS);
      expect(nav.invalidateAll).toHaveBeenCalledTimes(1);
      expect(whatsappOn()).toBe(false);
      stop();
      await vi.advanceTimersByTimeAsync(WHATSAPP_SWITCH_RECHECK_MS);
      expect(fetchSwitch).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it('only the dedicated 404 retries its load when re-enabled, even without prior layout data', async () => {
    const stop = watchWhatsAppSwitch();
    try {
      state.page.data = {};
      state.page.status = 404;
      state.page.url = new URL('http://localhost/en/channels/whatsapp');
      answer = server.on = false;
      focus();
      await settle();
      expect(nav.invalidateAll).not.toHaveBeenCalled();
      answer = server.on = true;
      focus();
      await settle();
      expect(nav.invalidateAll).toHaveBeenCalledTimes(1);
      focus();
      await settle();
      expect(nav.invalidateAll).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it('an answer that lands after stop, or after a newer watcher started, changes nothing', async () => {
    const held = heldReads();
    const first = watchWhatsAppSwitch();
    focus();
    await settle();
    first(); // the shell unmounted (org switch remount)
    const second = watchWhatsAppSwitch();
    held[0](Response.json({ enabled: false }));
    await settle();
    expect(plugins.setPluginEnabled).not.toHaveBeenCalled();
    expect(fetchSwitch).toHaveBeenCalledTimes(1);
    second();
  });
});
