<script lang="ts">
  import { subscribePluginsChanged } from '$lib/realtime/org-events';
  import { refreshPluginNav } from '$lib/state/plugin-nav.svelte';

  let {
    orgId,
    profileId,
    crmView,
    simulation,
  }: {
    orgId?: string | null;
    profileId?: string | null;
    crmView: boolean;
    simulation: boolean;
  } = $props();

  $effect(() => {
    if (!orgId || !profileId || !crmView || simulation) return;
    const refresh = () => void refreshPluginNav('background');
    return subscribePluginsChanged(orgId, profileId, refresh, refresh);
  });
</script>
