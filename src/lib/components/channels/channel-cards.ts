import { isChannelPlugin } from '$lib/components/layout/sections';
import {
  isPluginOff,
  pluginNavState,
  samePluginScope,
  type PluginNavScope,
} from '$lib/state/plugin-nav.svelte';

type ChannelCard = {
  pluginId: string;
  title: string;
  description: string;
  icon?: string;
  status?: string;
};

export function channelCards(
  initial: readonly ChannelCard[],
  renderedFor: PluginNavScope | null,
): ChannelCard[] {
  const cards = new Map<string, ChannelCard>();
  const sameTarget = samePluginScope(renderedFor, pluginNavState.scope);
  for (const card of initial) {
    if (card.pluginId === 'gmail' || (sameTarget && !isPluginOff(card.pluginId)))
      cards.set(card.pluginId, card);
  }
  for (const entry of pluginNavState.controlCenters) {
    if (isChannelPlugin(entry)) cards.set(entry.pluginId, entry);
  }
  return [...cards.values()];
}
