// TODO(handoff): hand-kept map; plugins.ui.list does not carry manifest channels.
// Slice 1b can add them (specs/208-plugin-off-means-gone/plan.md, Known limits).
const channelPlugins = new Map([
  ['whatsapp', 'whatsapp'],
  ['telegram', 'telegram'],
  ['discord', 'discord'],
  ['whatsapp-cloud', 'meta-graph'],
  ['messenger', 'meta-graph'],
  ['instagram', 'meta-graph'],
]);

/** Inbox kinds that name WhatsApp. They stay stored and are hidden while the plugin is off. */
export const WHATSAPP_INBOX_KINDS = [
  'channel.whatsapp_claim_refused',
  'channel.whatsapp_dev_copy_linked',
  'channel.whatsapp_logged_out',
  'reminders.account_unlinked',
];

export function pluginForChannel(channel: string): string | undefined {
  return channelPlugins.get(channel);
}

export function offChannels(off: readonly string[]): string[] {
  const offPlugins = new Set(off);
  return Array.from(channelPlugins, ([channel, plugin]) => ({ channel, plugin }))
    .filter(({ plugin }) => offPlugins.has(plugin))
    .map(({ channel }) => channel);
}
export function channelPluginDisplayName(channel: string): string {
  if (channel === 'whatsapp' || channel === 'whatsapp-cloud') return 'WhatsApp';
  return channel.charAt(0).toUpperCase() + channel.slice(1);
}
