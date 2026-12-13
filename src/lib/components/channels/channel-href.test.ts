import { describe, expect, it } from 'vitest';
import { channelHref, visibleLinkPlugins } from './channel-href';

describe('channelHref (spec 043)', () => {
  it('links gateway channels to comms settings without ai; Gmail stays', () => {
    expect(channelHref('telegram', false, true)).toBe('/settings?s=comms');
    expect(channelHref('gmail', false, false)).toBe('/channels/gmail');
  });
  it('is unchanged with ai for other channels', () => {
    expect(channelHref('telegram', true, true)).toBe('/channels/telegram');
    expect(channelHref('telegram', true, false)).toBe('/channels/telegram');
  });
});

describe('channelHref for WhatsApp (spec 168 FR-01, SC-01c)', () => {
  it('links to the chat whenever the viewer can open it, with or without ai', () => {
    expect(channelHref('whatsapp', true, true)).toBe('/channels/whatsapp');
    expect(channelHref('whatsapp', false, true)).toBe('/channels/whatsapp');
  });
  it('without the chat: diagnostics with ai, comms settings without', () => {
    expect(channelHref('whatsapp', true, false)).toBe('/channels/whatsapp/diagnostics');
    expect(channelHref('whatsapp', false, false)).toBe('/settings?s=comms');
  });
});

describe('visibleLinkPlugins (spec 043, /account/connections)', () => {
  const plugins = [
    { pluginId: 'a', link: { mode: 'iframe' } },
    { pluginId: 'b', link: { mode: 'qr' } },
    { pluginId: 'c', link: { mode: 'form' } },
  ];
  it('drops iframe entries without ai, keeps qr and form', () => {
    expect(visibleLinkPlugins(plugins, false).map((p) => p.pluginId)).toEqual(['b', 'c']);
  });
  it('keeps everything with ai', () => {
    expect(visibleLinkPlugins(plugins, true)).toEqual(plugins);
  });
});
