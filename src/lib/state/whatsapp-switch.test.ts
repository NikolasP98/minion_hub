// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ invalidateAll: vi.fn(async () => {}) }));
const state = vi.hoisted(() => ({ page: { data: {} as Record<string, unknown> } }));
const plugins = vi.hoisted(() => ({ setPluginEnabled: vi.fn() }));
vi.mock('$app/navigation', () => nav);
vi.mock('$app/state', () => state);
vi.mock('$lib/state/plugin-nav.svelte', () => plugins);

const { whatsappOn, watchWhatsAppSwitch } = await import('./whatsapp-switch.svelte');

let answer: boolean;
const fetchSwitch = vi.fn(async () => Response.json({ enabled: answer }));
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.clearAllMocks();
  state.page.data = {};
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
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(fetchSwitch).toHaveBeenCalledWith('/api/plugins/whatsapp-switch', { cache: 'no-store' });
    expect(nav.invalidateAll).not.toHaveBeenCalled();

    answer = false; // another tab or admin switched it off
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(plugins.setPluginEnabled).toHaveBeenCalledWith('whatsapp', false);
    expect(nav.invalidateAll).toHaveBeenCalledTimes(1);

    stop();
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(fetchSwitch).toHaveBeenCalledTimes(2);
  });
});
