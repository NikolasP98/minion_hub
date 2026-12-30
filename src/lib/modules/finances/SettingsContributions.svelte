<script lang="ts">
  import { invalidate } from '$app/navigation';
  import { page } from '$app/state';
  import SusiiSettingsCard from '$lib/modules/susii/SusiiSettingsCard.svelte';
  import type { FinanceSettingsContribution } from './settings';

  let {
    contributions,
    canEdit,
  }: {
    contributions: FinanceSettingsContribution[];
    canEdit: boolean;
  } = $props();

  const cards = { susii: SusiiSettingsCard };
  const refresh = () => invalidate('finance:settings-contributions');
</script>

<svelte:window onfocus={refresh} />

{#key page.data.activeOrgId}
  {#each contributions as contribution (contribution.id)}
    {@const Card = cards[contribution.id]}
    <Card connection={contribution.connection} {canEdit} onUnavailable={refresh} />
  {/each}
{/key}
