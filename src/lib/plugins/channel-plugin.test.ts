import { expect, it } from 'vitest';
import { offChannels, pluginForChannel } from './channel-plugin';

it.each([
  ['whatsapp', 'whatsapp'],
  ['telegram', 'telegram'],
  ['discord', 'discord'],
  ['whatsapp-cloud', 'meta-graph'],
  ['messenger', 'meta-graph'],
  ['instagram', 'meta-graph'],
  ['email', undefined],
  ['constructor', undefined],
])('maps %s to %s', (channel, plugin) => {
  expect(pluginForChannel(channel)).toBe(plugin);
});

it('keeps the native WhatsApp and Meta channel sets independent', () => {
  expect(offChannels(['whatsapp'])).toEqual(['whatsapp']);
  expect(offChannels(['meta-graph', 'other', 'meta-graph']).sort()).toEqual([
    'instagram',
    'messenger',
    'whatsapp-cloud',
  ]);
  expect(offChannels([])).toEqual([]);
});
