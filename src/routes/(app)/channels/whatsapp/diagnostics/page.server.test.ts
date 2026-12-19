import { describe, expect, it, vi } from 'vitest';

const control = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('$lib/server/plugin-control-center', () => ({ loadPluginControlCenter: control }));

import { load } from './+page.server';

const run = (entitlements?: { plan: string; features: string[] }) =>
  load({
    url: new URL('https://hub.test/channels/whatsapp/diagnostics'),
    locals: { entitlements },
  } as never);

describe('/channels/whatsapp/diagnostics (spec 168 SC-01b)', () => {
  it('404s without ai: the control center needs the shared gateway token', async () => {
    await expect(run({ plan: 'base', features: [] })).rejects.toMatchObject({ status: 404 });
    expect(control).not.toHaveBeenCalled();
  });
  it('loads the WhatsApp control center with ai, and when entitlements did not resolve', async () => {
    await expect(run({ plan: 'premium', features: ['ai'] })).resolves.toEqual({ ok: true });
    await expect(run(undefined)).resolves.toEqual({ ok: true });
    expect(control).toHaveBeenCalledWith('whatsapp', expect.anything(), 'https://hub.test');
  });
});
