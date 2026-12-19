/**
 * Where a channel card links (spec 043). A gateway channel's control center needs the shared
 * gateway token, so without `ai` it links to the comms settings tab instead (R8). Gmail is hub-native.
 * WhatsApp (spec 168 FR-01): the hub-native chat when the viewer can open it (`canChat` =
 * `canViewPath('/channels/whatsapp')`), otherwise its control center, now at `/diagnostics`.
 */
export function channelHref(pluginId: string, ai: boolean, canChat: boolean): string {
  if (pluginId === 'whatsapp' && canChat) return '/channels/whatsapp';
  if (pluginId === 'gmail') return '/channels/gmail';
  if (!ai) return '/settings?s=comms';
  return pluginId === 'whatsapp' ? '/channels/whatsapp/diagnostics' : `/channels/${pluginId}`;
}

/** `iframe` link entries embed a plugin UI that needs the shared gateway token (R8): not rendered without `ai`. */
export function visibleLinkPlugins<T extends { link: { mode: string } }>(
  plugins: T[],
  ai: boolean,
): T[] {
  return ai ? plugins : plugins.filter((p) => p.link.mode !== 'iframe');
}
