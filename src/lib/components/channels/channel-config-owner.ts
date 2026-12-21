import { page } from '$app/state';
import { hostsState } from '$lib/state/features/hosts.svelte';
import { isChannelOff, pluginNavState, samePluginScope } from '$lib/state/plugin-nav.svelte';

export function captureChannelConfigOwner(channel: string): () => boolean {
  const scope = pluginNavState.scope;
  const org = page.data.activeOrgId;
  const actor = page.data.user?.id;
  const host = hostsState.activeHostId;
  const build = hostsState.activeChannel;
  return () =>
    org === page.data.activeOrgId &&
    actor === page.data.user?.id &&
    host === hostsState.activeHostId &&
    build === hostsState.activeChannel &&
    samePluginScope(scope, pluginNavState.scope) &&
    !isChannelOff(channel);
}
